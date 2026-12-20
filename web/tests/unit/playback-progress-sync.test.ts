/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/fetch-json';

const { fetchJson } = vi.hoisted(() => ({ fetchJson: vi.fn() }));

vi.mock('@/lib/api/fetch-json', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/fetch-json')>()),
  fetchJson,
}));
vi.mock('@/lib/log/client', () => ({
  createClientLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

const HASH = 'f'.repeat(64);
const INPUT = {
  userId: 'u1',
  catalogId: 'cat',
  hash: HASH,
  durationSec: 120,
  completed: false,
};

async function loadModules() {
  const sync = await import('@/lib/offline/playback-progress-sync');
  const db = await import('@/lib/offline/downloads-db');
  return { db, sync };
}

describe('offline playback progress sync', () => {
  beforeEach(() => {
    vi.resetModules();
    fetchJson.mockReset();
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends pagehide immediately and drops a late failure after a newer backward seek', async () => {
    const { db, sync } = await loadModules();
    let fail!: (error: Error) => void;
    fetchJson.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce({});
    const first = sync.sendPlaybackProgress({ ...INPUT, positionSec: 80 }, false);
    const second = sync.sendPlaybackProgress({ ...INPUT, positionSec: 20 }, true);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    await second;
    fail(new TypeError('Failed to fetch'));
    await Promise.all([first, second]);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect(fetchJson.mock.calls[1][1].keepalive).toBe(true);
    expect(JSON.parse(fetchJson.mock.calls[1][1].body).positionSec).toBe(20);
    expect(await db.listPendingPlaybackProgress(INPUT.userId)).toEqual([]);
  });

  it('keeps successful online playback saves out of IndexedDB', async () => {
    const { db, sync } = await loadModules();
    const read = vi.spyOn(db, 'getPendingPlaybackProgress');
    await sync.sendPlaybackProgress({ ...INPUT, positionSec: 30 }, false);
    await sync.sendPlaybackProgress({ ...INPUT, positionSec: 60 }, false);
    expect(read).not.toHaveBeenCalled();
  });

  it('retires an earlier queued revision after a newer foreground seek succeeds', async () => {
    const { db, sync } = await loadModules();
    fetchJson.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({});
    await sync.sendPlaybackProgress({ ...INPUT, positionSec: 80 }, false);
    expect(await db.listPendingPlaybackProgress(INPUT.userId)).toHaveLength(1);
    await sync.sendPlaybackProgress({ ...INPUT, positionSec: 20 }, false);
    await sync.flushPendingPlaybackProgress(INPUT.userId);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect(await db.listPendingPlaybackProgress(INPUT.userId)).toEqual([]);
  });

  it('skips pending retries during a foreground seek', async () => {
    const { db, sync } = await loadModules();
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 80 });
    let finish!: () => void;
    fetchJson.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const current = sync.sendPlaybackProgress({ ...INPUT, positionSec: 20 }, true);
    const list = vi.spyOn(db, 'listPendingPlaybackProgress');
    const remove = vi.spyOn(db, 'deletePendingPlaybackProgress');
    const flush = sync.flushPendingPlaybackProgress(INPUT.userId);
    await db.getPendingPlaybackProgress(INPUT.userId, INPUT.catalogId, HASH);
    finish();
    await Promise.all([current, flush]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(fetchJson.mock.calls[0][1].headers['X-Playback-Owner']).toBe(INPUT.userId);
    expect(await db.listPendingPlaybackProgress(INPUT.userId)).toEqual([]);
  });

  it('does not replace a new offline seek after a delayed failure', async () => {
    const { db, sync } = await loadModules();
    let fail!: (error: Error) => void;
    fetchJson.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const current = sync.sendPlaybackProgress({ ...INPUT, positionSec: 80 }, false);
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 20 });
    fail(new TypeError('offline'));
    await current;
    expect(await db.listPendingPlaybackProgress(INPUT.userId)).toEqual([
      expect.objectContaining({ positionSec: 20 }),
    ]);
  });

  it('coalesces changes and syncs a backward seek as authoritative', async () => {
    fetchJson.mockResolvedValue({});
    const { db, sync } = await loadModules();
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 80 });
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 20 });

    await expect(sync.flushPendingPlaybackProgress('u1')).resolves.toEqual({
      attempted: 1,
      synced: 1,
      discarded: 0,
      failed: 0,
    });
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(fetchJson).toHaveBeenCalledWith(
      `/api/catalogs/cat/recordings/${HASH}/progress`,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          positionSec: 20,
          durationSec: 120,
          completed: false,
        }),
      }),
    );
    expect(await db.listPendingPlaybackProgress('u1')).toEqual([]);
  });

  it.each([401, 408, 429, 503])(
    'preserves a newer foreground seek when the server returns %s',
    async (status) => {
      const { db, sync } = await loadModules();
      await sync.queuePlaybackProgress({ ...INPUT, positionSec: 80 });
      const notify = vi.fn();
      sync.subscribeToPendingPlaybackProgress(notify);
      fetchJson.mockRejectedValueOnce(new ApiError('Retry later', status));
      await sync.sendPlaybackProgress({ ...INPUT, positionSec: 0 }, false);
      expect(fetchJson.mock.calls[0][1].skipAuthCheck).toBe(true);
      expect(notify).not.toHaveBeenCalled();
      expect(await db.listPendingPlaybackProgress(INPUT.userId)).toEqual([
        expect.objectContaining({ positionSec: 0 }),
      ]);
      await sync.flushPendingPlaybackProgress(INPUT.userId);
      expect(JSON.parse(fetchJson.mock.calls[1][1].body).positionSec).toBe(0);
    },
  );

  it('normalizes the foreground save and its deferred HTTP retry identically', async () => {
    const { db, sync } = await loadModules();
    fetchJson.mockRejectedValueOnce(new ApiError('Retry later', 503));
    await sync.sendPlaybackProgress({ ...INPUT, positionSec: -10, durationSec: 0 }, false);
    const expected = { positionSec: 0, durationSec: null, completed: false };
    expect(JSON.parse(fetchJson.mock.calls[0][1].body)).toEqual(expected);
    expect(await db.listPendingPlaybackProgress(INPUT.userId)).toEqual([
      expect.objectContaining(expected),
    ]);
  });

  it('retains failed updates and retries them later', async () => {
    fetchJson.mockRejectedValueOnce(new TypeError('offline'));
    const { db, sync } = await loadModules();
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 35 });

    await expect(sync.flushPendingPlaybackProgress('u1')).resolves.toEqual({
      attempted: 1,
      synced: 0,
      discarded: 0,
      failed: 1,
    });
    expect(await db.listPendingPlaybackProgress('u1')).toHaveLength(1);

    fetchJson.mockResolvedValueOnce({});
    await expect(sync.flushPendingPlaybackProgress('u1')).resolves.toEqual({
      attempted: 1,
      synced: 1,
      discarded: 0,
      failed: 0,
    });
    expect(await db.listPendingPlaybackProgress('u1')).toEqual([]);
  });

  it('discards a revision rejected by a terminal client error', async () => {
    fetchJson.mockRejectedValueOnce(new ApiError('Not found', 404));
    const { db, sync } = await loadModules();
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 35 });

    await expect(sync.flushPendingPlaybackProgress('u1')).resolves.toEqual({
      attempted: 1,
      synced: 0,
      discarded: 1,
      failed: 0,
    });
    expect(await db.listPendingPlaybackProgress('u1')).toEqual([]);
  });

  it.each([401, 408, 429, 500])(
    'retains a revision rejected with retryable status %s',
    async (status) => {
      fetchJson.mockRejectedValueOnce(new ApiError('Retry later', status));
      const { db, sync } = await loadModules();
      await sync.queuePlaybackProgress({ ...INPUT, positionSec: 35 });

      await expect(sync.flushPendingPlaybackProgress('u1')).resolves.toEqual({
        attempted: 1,
        synced: 0,
        discarded: 0,
        failed: 1,
      });
      expect(await db.listPendingPlaybackProgress('u1')).toHaveLength(1);
    },
  );

  it('does not discard a newer revision after a terminal response', async () => {
    let rejectRequest: ((error: ApiError) => void) | undefined;
    fetchJson
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectRequest = reject;
          }),
      )
      .mockRejectedValueOnce(new TypeError('offline'));
    const { db, sync } = await loadModules();
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 10 });

    const flush = sync.flushPendingPlaybackProgress('u1');
    await vi.waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(1));
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 45 });
    rejectRequest?.(new ApiError('Not found', 404));

    await expect(flush).resolves.toEqual({
      attempted: 2,
      synced: 0,
      discarded: 0,
      failed: 1,
    });
    expect(await db.listPendingPlaybackProgress('u1')).toEqual([
      expect.objectContaining({ positionSec: 45 }),
    ]);
  });

  it('sends a newer update queued during an in-flight sync', async () => {
    let finishRequest: (() => void) | undefined;
    fetchJson.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRequest = resolve;
        }),
    );
    const { db, sync } = await loadModules();
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 10 });

    const flush = sync.flushPendingPlaybackProgress('u1');
    await vi.waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(1));
    await sync.queuePlaybackProgress({ ...INPUT, positionSec: 45 });
    finishRequest?.();
    await expect(flush).resolves.toEqual({
      attempted: 2,
      synced: 1,
      discarded: 0,
      failed: 0,
    });

    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchJson.mock.calls[1]?.[1]?.body))).toMatchObject({
      positionSec: 45,
    });
    expect(await db.listPendingPlaybackProgress('u1')).toEqual([]);
  });
});
