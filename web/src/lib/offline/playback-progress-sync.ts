'use client';

import { ApiError, fetchJson, isFinalClientError, isNetworkFailure } from '@/lib/api/fetch-json';
import { buildPlaybackProgressUrl } from '@/lib/api/recording-urls';
import { createClientLogger } from '@/lib/log/client';
import {
  deletePendingPlaybackProgress,
  listPendingPlaybackProgress,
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

export function queuePlaybackProgress(input: PendingPlaybackProgressInput): Promise<void> {
  return storeAndNotify(normalizeProgress(input));
}

async function storeAndNotify(
  entry: PendingPlaybackProgressInput,
  supersededRevision?: number | null,
): Promise<void> {
  await putPendingPlaybackProgress(entry, supersededRevision);
  for (const listener of pendingListeners) listener(entry.userId);
}

export function subscribeToPendingPlaybackProgress(
  listener: (userId: string) => void,
): () => void {
  pendingListeners.add(listener);
  return () => pendingListeners.delete(listener);
}

// Serialize foreground writes and retries per listener and recording. Start
// the first request synchronously so a pagehide keepalive can leave the page.
interface WriteQueue {
  last: Promise<void> | null;
  action: number;
}

const writes = new Map<string, WriteQueue>();

function serializeWrite(
  entry: PendingPlaybackProgressInput,
  kind: 'action' | 'retry',
  send: (isLatest: () => boolean) => Promise<void>,
): Promise<void> {
  const key = JSON.stringify([entry.userId, entry.hash]);
  const queue = writes.get(key) ?? { last: null, action: 0 };
  writes.set(key, queue);
  if (kind === 'action') queue.action++;
  const action = queue.action;
  const run = () => send(() => queue.action === action);
  const current: Promise<void> = (queue.last ? queue.last.then(run, run) : run()).finally(() => {
    if (queue.last === current) writes.delete(key);
  });
  queue.last = current;
  return current;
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

export function sendPlaybackProgress(
  input: PendingPlaybackProgressInput,
  keepalive: boolean,
): Promise<void> {
  const entry = normalizeProgress(input);
  return serializeWrite(entry, 'action', async (isLatest) => {
    // Capture only the revision superseded by this action. A newer offline
    // change in another tab must survive our acknowledgement.
    const pending = getPendingPlaybackProgress(entry.userId, entry.catalogId, entry.hash)
      .catch(() => undefined);
    try {
      await putProgress(entry, keepalive);
    } catch (error) {
      const supersededRevision = (await pending)?.revision ?? null;
      if (!isLatest()) return;
      if (isNetworkFailure(error)) {
        await storeAndNotify(entry, supersededRevision);
      } else if (error instanceof ApiError && !isTerminalClientError(error)) {
        // Replace a stale seek, but wait for the next flush trigger instead
        // of immediately retrying a rate limit or a changed session.
        await putPendingPlaybackProgress(entry, supersededRevision);
      }
      return;
    }
    const older = await pending;
    if (older) await deletePendingPlaybackProgress(older.key, older.revision);
  });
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
        await serializeWrite(entry, 'retry', async () => {
          // A foreground write may have retired this revision since the list read.
          const latest = await getPendingPlaybackProgress(userId, entry.catalogId, entry.hash);
          if (!latest) return;
          if (latest.revision !== entry.revision) {
            rerunRequested.add(userId);
            return;
          }
          await putProgress(entry, false);
          if (await deletePendingPlaybackProgress(entry.key, entry.revision)) {
            result.synced += 1;
          } else {
            // Playback changed during the request. Send the newer revision now.
            rerunRequested.add(userId);
          }
        });
      } catch (error) {
        if (isTerminalClientError(error)) {
          try {
            const deleted = await deletePendingPlaybackProgress(
              entry.key,
              entry.revision,
            );
            if (deleted) {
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
