'use client';

import { ApiError, fetchJson, isFinalClientError, isNetworkFailure } from '@/lib/api/fetch-json';
import { buildPlaybackProgressUrl } from '@/lib/api/recording-urls';
import { createClientLogger } from '@/lib/log/client';
import {
  deletePendingPlaybackProgress,
  listPendingPlaybackProgress,
  makePendingPlaybackProgressKey,
  getPendingPlaybackProgress,
  putPendingPlaybackProgress,
  type PendingPlaybackProgressInput,
} from '@/lib/offline/downloads-db';

const logger = createClientLogger('playbackProgressSync');

export interface PlaybackProgressFlushResult {
  attempted: number;
  synced: number;
  discarded: number;
  failed: number;
}

const activeFlushes = new Map<string, Promise<PlaybackProgressFlushResult>>();
const rerunRequested = new Set<string>();
const pendingListeners = new Set<(userId: string) => void>();

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

// A 401 is excluded on top of the shared rule: the user may sign in again, and
// the pending progress is theirs to keep until then.
function isTerminalClientError(error: unknown): error is ApiError {
  return isFinalClientError(error) && error.status !== 401;
}

function normalizeProgress(input: PendingPlaybackProgressInput): PendingPlaybackProgressInput {
  const durationSec =
    input.durationSec !== null &&
    Number.isFinite(input.durationSec) &&
    input.durationSec > 0
      ? input.durationSec
      : null;
  return { ...input, positionSec: finiteNonNegative(input.positionSec), durationSec };
}

// Only touch IndexedDB on foreground saves if this tab saw pending work
// during restore, a reconnect, or an earlier failed save.
const pendingKeys = new Set<string>();
const sending = new Map<string, PendingPlaybackProgressInput>();

export async function restorePendingProgress(userId: string, catalogId: string, hash: string) {
  const entry = await getPendingPlaybackProgress(userId, catalogId, hash);
  if (entry) pendingKeys.add(entry.key);
  return entry;
}

export function queuePlaybackProgress(input: PendingPlaybackProgressInput): Promise<void> {
  const entry = normalizeProgress(input);
  const key = makePendingPlaybackProgressKey(entry.userId, entry.catalogId, entry.hash);
  sending.delete(key);
  return storeProgress(entry, key, true);
}

async function storeProgress(
  entry: PendingPlaybackProgressInput, key: string, notify: boolean, revision?: number | null,
) {
  pendingKeys.add(key);
  await putPendingPlaybackProgress(entry, revision);
  if (notify) for (const listener of pendingListeners) listener(entry.userId);
}

export function subscribeToPendingPlaybackProgress(
  listener: (userId: string) => void,
): () => void {
  pendingListeners.add(listener);
  return () => pendingListeners.delete(listener);
}

function putProgress(entry: PendingPlaybackProgressInput, keepalive: boolean) {
  return fetchJson(buildPlaybackProgressUrl(entry.catalogId, entry.hash), {
    method: 'PUT',
    skipAuthCheck: true,
    headers: { 'Content-Type': 'application/json', 'X-Playback-Owner': entry.userId },
    body: JSON.stringify({
      positionSec: entry.positionSec,
      durationSec: entry.durationSec,
      completed: entry.completed,
    }),
    keepalive,
  });
}

export async function sendPlaybackProgress(
  input: PendingPlaybackProgressInput,
  keepalive: boolean,
): Promise<void> {
  const entry = normalizeProgress(input);
  const key = makePendingPlaybackProgressKey(entry.userId, entry.catalogId, entry.hash);
  sending.set(key, entry);
  const pending = pendingKeys.has(key)
    ? getPendingPlaybackProgress(entry.userId, entry.catalogId, entry.hash).catch(() => undefined)
    : undefined;
  try {
    // Start immediately, including pagehide while a pause save is in flight.
    await putProgress(entry, keepalive);
    const older = await pending;
    if (older && sending.get(key) === entry && await deletePendingPlaybackProgress(key, older.revision)) {
      pendingKeys.delete(key);
    }
  } catch (error) {
    const older = await pending;
    if (sending.get(key) !== entry) return;
    const offline = isNetworkFailure(error);
    if (!offline && (!(error instanceof ApiError) || isTerminalClientError(error))) return;
    // Defer HTTP errors until the next trigger to avoid retrying rate limits.
    await storeProgress(entry, key, offline, older?.revision ?? null);
  } finally {
    if (sending.get(key) === entry) sending.delete(key);
  }
}

async function runFlush(userId: string): Promise<PlaybackProgressFlushResult> {
  let pending;
  try {
    pending = await listPendingPlaybackProgress(userId);
  } catch (error) {
    logger.warn('Failed to read pending playback progress', { error });
    return { attempted: 0, synced: 0, discarded: 0, failed: 1 };
  }

  const result: PlaybackProgressFlushResult = {
    attempted: pending.length,
    synced: 0,
    discarded: 0,
    failed: 0,
  };

  await Promise.all(
    pending.map(async (entry) => {
      try {
        pendingKeys.add(entry.key);
        if (sending.has(entry.key)) return;
        await putProgress(entry, false);
        if (await deletePendingPlaybackProgress(entry.key, entry.revision)) {
          pendingKeys.delete(entry.key);
          result.synced += 1;
        } else {
          rerunRequested.add(userId);
        }
      } catch (error) {
        if (isTerminalClientError(error)) {
          try {
            const deleted = await deletePendingPlaybackProgress(
              entry.key,
              entry.revision,
            );
            if (deleted) {
              pendingKeys.delete(entry.key);
              result.discarded += 1;
              logger.info('Discarded rejected playback progress', {
                catalogId: entry.catalogId,
                hash: entry.hash,
                status: error.status,
              });
            } else {
              // A newer revision replaced the rejected request. Give that
              // revision its own attempt before deciding whether to discard it.
              rerunRequested.add(userId);
            }
            return;
          } catch (deleteError) {
            result.failed += 1;
            logger.warn('Failed to discard rejected playback progress', {
              catalogId: entry.catalogId,
              hash: entry.hash,
              error: deleteError,
            });
            return;
          }
        }
        result.failed += 1;
        logger.warn('Playback progress sync deferred', {
          catalogId: entry.catalogId,
          hash: entry.hash,
          error,
        });
      }
    }),
  );

  return result;
}

/**
 * Flush the latest coalesced playback state for this user. Concurrent triggers
 * share one run; a newer revision remains queued for the next trigger.
 */
export function flushPendingPlaybackProgress(
  userId: string,
): Promise<PlaybackProgressFlushResult> {
  const active = activeFlushes.get(userId);
  if (active) {
    rerunRequested.add(userId);
    return active;
  }

  const flush = (async () => {
    const total = { attempted: 0, synced: 0, discarded: 0, failed: 0 };
    do {
      rerunRequested.delete(userId);
      const pass = await runFlush(userId);
      total.attempted += pass.attempted;
      total.synced += pass.synced;
      total.discarded += pass.discarded;
      total.failed += pass.failed;
    } while (rerunRequested.delete(userId));
    return total;
  })().finally(() => {
    activeFlushes.delete(userId);
    // A trigger can arrive after the loop condition but before cleanup.
    if (rerunRequested.delete(userId)) {
      void flushPendingPlaybackProgress(userId);
    }
  });
  activeFlushes.set(userId, flush);
  return flush;
}
