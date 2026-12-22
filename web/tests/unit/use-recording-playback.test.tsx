import { StrictMode } from "react";
import * as api from "@/lib/api/fetch-json";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRecordingPlayback } from "@/app/(app)/catalog/[catalogId]/recording/[hash]/use-recording-playback";

const mocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  setRecordingPlaying: vi.fn(),
  session: { userId: null as string | null },
  downloadRecord: null as { userId: string | null } | null,
  flushPendingPlaybackProgress: vi.fn(),
  queuePlaybackProgress: vi.fn(() => Promise.resolve()),
  getPendingPlaybackProgress: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}));

vi.mock("@/contexts/audio-playback-context", () => ({
  useAudioPlayback: () => ({
    setRecordingPlaying: mocks.setRecordingPlaying,
  }),
}));

vi.mock("@/contexts/session-context", () => ({
  useSession: () => ({
    session: mocks.session.userId
      ? { user: { id: mocks.session.userId } }
      : null,
  }),
}));

vi.mock("@/lib/offline/playback-progress-sync", () => ({
  flushPendingPlaybackProgress: mocks.flushPendingPlaybackProgress,
  queuePlaybackProgress: mocks.queuePlaybackProgress,
}));

vi.mock("@/hooks/use-downloads", () => ({
  useDownloadRecord: () => mocks.downloadRecord,
}));

vi.mock("@/lib/offline/downloads-db", () => ({
  getPendingPlaybackProgress: mocks.getPendingPlaybackProgress,
}));

const HASH = "a".repeat(64);
const CATALOG_ID = "20260101_120000";
const STORAGE_KEY = `besedy-playback-position:u1:${HASH}`;
const COMPLETION_KEY = `besedy-playback-completed:u1:${HASH}`;

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

describe("useRecordingPlayback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-01T10:00:00Z"));
    mocks.searchParams = new URLSearchParams();
    mocks.session.userId = "u1";
    mocks.downloadRecord = null;
    mocks.flushPendingPlaybackProgress.mockResolvedValue({
      attempted: 0,
      synced: 0,
      failed: 0,
    });
    mocks.getPendingPlaybackProgress.mockResolvedValue(undefined);
    const storage = new Map<string, string>();
    vi.mocked(localStorage.getItem).mockImplementation((key: string) => storage.get(key) ?? null);
    vi.mocked(localStorage.setItem).mockImplementation((key: string, value: string) => {
      storage.set(key, value);
    });
    vi.mocked(localStorage.removeItem).mockImplementation((key: string) => {
      storage.delete(key);
    });
    vi.mocked(localStorage.clear).mockImplementation(() => {
      storage.clear();
    });
    localStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ progress: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    setVisibilityState("visible");
  });

  afterEach(() => {
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
  });

  it("never imports a different listener's position or completion on the same browser", async () => {
    const first = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {});
    act(() => first.result.current.handleAudioEnded(100));
    first.unmount();
    expect(localStorage.getItem(COMPLETION_KEY)).toBe("true");

    mocks.session.userId = "u2";
    localStorage.setItem(`besedy-playback-${HASH}`, "72");
    localStorage.setItem(`besedy-playback-completed-${HASH}`, "true");
    vi.mocked(fetch).mockClear();
    const second = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {});
    expect(second.result.current.seekRequest).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0][1]?.method).not.toBe("PUT");
    act(() => second.result.current.handleSeek(20));
    expect(localStorage.getItem(`besedy-playback-position:u2:${HASH}`)).toBe("20");
    expect(localStorage.getItem(COMPLETION_KEY)).toBe("true");
  });

  it("preserves an existing saved position when the page hides before playback initializes", () => {
    localStorage.setItem(STORAGE_KEY, "47");

    act(() => {
      renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
      window.dispatchEvent(new Event("pagehide"));
    });

    expect(localStorage.getItem(STORAGE_KEY)).toBe("47");
  });

  it("saves on hide", () => {
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));

    act(() => {
      result.current.setCurrentTime(91);
    });

    expect(result.current.clock.get()).toBe(91);

    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(localStorage.getItem(STORAGE_KEY)).toBe("91");
  });

  it("clears a stale saved position when the user seeks back to the start", () => {
    localStorage.setItem(STORAGE_KEY, "33");

    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));

    act(() => {
      vi.runAllTimers();
      result.current.handleSeek(0);
    });

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("does not turn the player's own seek into a seek request", () => {
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));

    act(() => {
      vi.runAllTimers();
      result.current.handlePlayerSeek(70);
    });

    // The player has already moved the media element; a request would seek
    // it a second time. The page still follows and remembers the position.
    expect(result.current.seekRequest).toBeUndefined();
    expect(result.current.clock.get()).toBe(70);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("70");

    act(() => {
      result.current.handleSeek(42);
    });
    expect(result.current.seekRequest?.time).toBe(42);
  });

  it("clears the shared playback state when the event page closes", () => {
    const { result, unmount } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));

    act(() => result.current.handlePlayingChange(true));
    expect(mocks.setRecordingPlaying).toHaveBeenLastCalledWith(true);

    unmount();
    expect(mocks.setRecordingPlaying).toHaveBeenLastCalledWith(false);
  });

  it("restores a bounded seek from the URL", () => {
    mocks.searchParams = new URLSearchParams({ seek: "12.5", end: "18.75" });

    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));

    expect(result.current.seekRequest).toEqual({
      time: 12.5,
      end: 18.75,
      key: expect.any(Number),
    });
  });

  it("ignores an end that does not follow the URL seek", () => {
    mocks.searchParams = new URLSearchParams({ seek: "12.5", end: "12" });

    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));

    expect(result.current.seekRequest).toEqual({
      time: 12.5,
      key: expect.any(Number),
    });
  });

  it("keeps the saved position when a linked passage is only looked at", async () => {
    localStorage.setItem(STORAGE_KEY, "81");
    mocks.searchParams = new URLSearchParams({ seek: "10" });
    const { result, unmount } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {});
    act(() => {
      // The player applies the link's position.
      result.current.setCurrentTime(10);
      window.dispatchEvent(new Event("pagehide"));
    });
    unmount();

    expect(localStorage.getItem(STORAGE_KEY)).toBe("81");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["plays", "12", (view: ReturnType<typeof useRecordingPlayback>) => {
      view.handlePlayingChange(true);
      view.setCurrentTime(12);
    }],
    ["seeks", "40", (view: ReturnType<typeof useRecordingPlayback>) => view.handlePlayerSeek(40)],
  ])("saves the position once the listener %s from a link", async (_action, saved, listen) => {
    localStorage.setItem(STORAGE_KEY, "81");
    mocks.searchParams = new URLSearchParams({ seek: "10" });
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {});
    act(() => {
      result.current.setCurrentTime(10);
      listen(result.current);
    });

    expect(localStorage.getItem(STORAGE_KEY)).toBe(saved);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("drops an applied link from the address without restoring the saved position over it", async () => {
    localStorage.setItem(STORAGE_KEY, "81");
    const routerState = { __NA: true };
    window.history.replaceState(routerState, "", "/catalog/c1/event/3?seek=10&end=20&play=1&backTo=%2Fbookmarks#t");
    mocks.searchParams = new URLSearchParams(window.location.search);
    const { result, rerender } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    // Kept until the player is there, so a reload before that still opens the link.
    expect(window.location.search).toContain("seek=10");

    act(() => result.current.setCurrentTime(10));
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      "/catalog/c1/event/3?backTo=%2Fbookmarks#t"
    );
    // Next drops a navigation still in progress when its state is replaced.
    expect(window.history.state).toEqual(routerState);
    mocks.searchParams = new URLSearchParams(window.location.search);
    rerender();
    await act(async () => {});

    expect(result.current.seekRequest).toMatchObject({ time: 10, end: 20 });
    expect(fetch).not.toHaveBeenCalled();
    window.history.replaceState(null, "", "/");
  });

  it("asks the player to play only for bookmarks", () => {
    mocks.searchParams = new URLSearchParams({ seek: "10", play: "1" });
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    expect(result.current.seekRequest).toMatchObject({ time: 10, autoPlay: true });

    act(() => result.current.handleSeek(20));
    expect(result.current.seekRequest?.autoPlay).toBeUndefined();

    act(() => result.current.handlePlayFrom(30));
    expect(result.current.seekRequest).toMatchObject({ time: 30, autoPlay: true });
  });

  it("lets a player that comes back continue where the listener was, without starting it", () => {
    mocks.searchParams = new URLSearchParams({ seek: "10", play: "1" });
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    const link = result.current.seekRequest;

    // Nothing was reached yet, so the next player still has the link to follow.
    act(() => result.current.handlePlayerUnmount());
    expect(result.current.seekRequest).toBe(link);

    act(() => result.current.handlePlayFrom(30));
    const bookmark = result.current.seekRequest;
    act(() => {
      vi.advanceTimersByTime(1_000);
      result.current.setCurrentTime(900);
      result.current.handlePlayerUnmount();
    });
    expect(result.current.seekRequest).toEqual({ time: 900, key: expect.any(Number) });
    expect(result.current.seekRequest?.key).not.toBe(bookmark?.key);

    // Back at the start by choice, which is also a place to continue from.
    act(() => result.current.handlePlayFrom(30));
    act(() => result.current.handlePlayerSeek(0));
    act(() => result.current.handlePlayerUnmount());
    expect(result.current.seekRequest).toEqual({ time: 0, key: expect.any(Number) });
  });

  it("keeps the end of a linked passage for a player that comes back", () => {
    mocks.searchParams = new URLSearchParams({ seek: "10", end: "20" });
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    act(() => result.current.handlePlayingChange(true));
    act(() => result.current.setCurrentTime(15));
    act(() => result.current.handlePlayerUnmount());

    expect(result.current.seekRequest).toMatchObject({ time: 15, end: 20 });
    expect(mocks.setRecordingPlaying).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ["seeks back before it", (view: ReturnType<typeof useRecordingPlayback>) => view.handlePlayerSeek(5), 5],
    ["reaches it", (view: ReturnType<typeof useRecordingPlayback>) => {
      view.setCurrentTime(20);
      view.setCurrentTime(19.98);
    }, 19.98],
  ])("forgets the end of a linked passage once the listener %s", (_action, listen, time) => {
    mocks.searchParams = new URLSearchParams({ seek: "10", end: "20" });
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    act(() => result.current.setCurrentTime(10));
    act(() => listen(result.current));
    act(() => result.current.handlePlayerUnmount());

    expect(result.current.seekRequest).toEqual({ time, key: expect.any(Number) });
  });

  it("restores a saved position synchronously under React Strict Mode", async () => {
    // StrictMode's setup -> cleanup -> setup would drop a deferred-microtask
    // restore, so restoring the saved position must be synchronous.
    localStorage.setItem(STORAGE_KEY, "47");

    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH), {
      wrapper: StrictMode,
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.seekRequest?.time).toBe(47);
  });

  it("restores the furthest server position", async () => {
    localStorage.setItem(STORAGE_KEY, "20");
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          progress: {
            positionSec: 75,
            durationSec: 100,
            completed: false,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    expect(result.current.seekRequest?.time).toBe(20);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.seekRequest?.time).toBe(75);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("75");
  });

  it("keeps a pending offline backward seek authoritative", async () => {
    mocks.session.userId = "u1";
    localStorage.setItem(STORAGE_KEY, "20");
    mocks.getPendingPlaybackProgress.mockResolvedValue({
      key: `u1:${CATALOG_ID}:${HASH}`,
      userId: "u1",
      catalogId: CATALOG_ID,
      hash: HASH,
      positionSec: 20,
      durationSec: 100,
      completed: false,
      revision: 1,
      updatedAt: Date.now(),
    });
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          progress: {
            positionSec: 75,
            durationSec: 100,
            completed: false,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.flushPendingPlaybackProgress).toHaveBeenCalledWith("u1");
    expect(result.current.seekRequest?.time).toBe(20);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("20");
  });

  it("queues a seek to zero made before a failed remote restore", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("offline"));
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    act(() => result.current.handlePlayerSeek(0));
    await act(async () => {});
    expect(mocks.queuePlaybackProgress).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", positionSec: 0, completed: false })
    );
  });

  it("keeps a manual seek made before the offline download owner loads", () => {
    mocks.session.userId = null;
    localStorage.setItem(STORAGE_KEY, "75");
    const { result, rerender } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    act(() => result.current.handleSeek(0));
    mocks.downloadRecord = { userId: "u1" };
    rerender();
    expect(result.current.seekRequest?.time).toBe(0);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(mocks.queuePlaybackProgress).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", positionSec: 0 })
    );
  });

  it("keeps an offline listener's progress separate when a different session connects", async () => {
    mocks.session.userId = null;
    mocks.downloadRecord = { userId: "owner" };
    const { result, rerender } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    act(() => result.current.handleSeek(30));
    mocks.session.userId = "other";
    rerender();
    await act(async () => {});
    act(() => result.current.handleSeek(45));
    expect(localStorage.getItem(`besedy-playback-position:owner:${HASH}`)).toBe("45");
    expect(localStorage.getItem(`besedy-playback-position:other:${HASH}`)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("queues progress for the download owner when the server is unreachable", async () => {
    mocks.session.userId = null;
    mocks.downloadRecord = { userId: "owner" };

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      result.current.setCurrentTime(30);
    });
    act(() => {
      result.current.handlePlayingChange(false);
    });

    expect(mocks.queuePlaybackProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner",
        catalogId: CATALOG_ID,
        hash: HASH,
        positionSec: 30,
        completed: false,
      })
    );
    // No server write: the position is merged on the next connection instead.
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("imports a browser position when it is further than server progress", async () => {
    localStorage.setItem(STORAGE_KEY, "75");
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          progress: {
            positionSec: 20,
            durationSec: 100,
            completed: false,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.seekRequest?.time).toBe(75);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [, request] = vi.mocked(fetch).mock.calls[1];
    expect(request).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(request?.body))).toEqual({
      positionSec: 75,
      durationSec: 100,
      completed: false,
    });
  });

  it("imports browser-only progress immediately", async () => {
    localStorage.setItem(STORAGE_KEY, "47");

    renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    const [, request] = vi.mocked(fetch).mock.calls[1];
    expect(request).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(request?.body))).toEqual({
      positionSec: 47,
      durationSec: null,
      completed: false,
    });
  });

  it("completes a browser position left at the end on the next save when restore beats the duration", async () => {
    // Without a server row the duration is unknown at restore, so the
    // position is imported unfinished; the next lifecycle save completes it.
    localStorage.setItem(STORAGE_KEY, "16350");

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.seekRequest?.time).toBe(16350);
    const [, importRequest] = vi.mocked(fetch).mock.calls[1];
    expect(JSON.parse(String(importRequest?.body))).toEqual({
      positionSec: 16350,
      durationSec: null,
      completed: false,
    });

    act(() => {
      // The player applies the restore seek, then reports the duration.
      result.current.setCurrentTime(16350);
      result.current.handleDurationChange(16350.231);
    });
    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(COMPLETION_KEY)).toBe("true");
    expect(fetch).toHaveBeenCalledTimes(3);
    const [, completionRequest] = vi.mocked(fetch).mock.calls[2];
    expect(JSON.parse(String(completionRequest?.body))).toEqual({
      positionSec: 16350,
      durationSec: 16350.231,
      completed: true,
    });
  });

  it("keeps server completion authoritative and restarts at the beginning", async () => {
    localStorage.setItem(STORAGE_KEY, "75");
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          progress: {
            positionSec: 100,
            durationSec: 100,
            completed: true,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.seekRequest?.time).toBe(0);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(COMPLETION_KEY)).toBe("true");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("completes a browser position left at the end instead of resuming it", async () => {
    // Older clients saved the floored position again after the ended event.
    localStorage.setItem(STORAGE_KEY, "16350");
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          progress: {
            positionSec: 10159,
            durationSec: 16350.231,
            completed: false,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.seekRequest?.time).toBe(0);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(COMPLETION_KEY)).toBe("true");
    expect(fetch).toHaveBeenCalledTimes(2);
    const [, request] = vi.mocked(fetch).mock.calls[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      positionSec: 16350,
      durationSec: 16350.231,
      completed: true,
    });
  });

  it("does not overwrite further server progress when playback starts before restore", async () => {
    let resolveRestore: ((response: Response) => void) | undefined;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveRestore = resolve;
      }),
    );

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    act(() => {
      result.current.handlePlayingChange(true);
      result.current.setCurrentTime(1);
    });
    await act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRestore?.(
        new Response(
          JSON.stringify({
            progress: {
              positionSec: 75,
              durationSec: 100,
              completed: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.seekRequest?.time).toBe(75);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("throttles routine local saves while restore is pending", () => {
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(() => {}));

    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );

    act(() => {
      result.current.handlePlayingChange(true);
      result.current.setCurrentTime(1);
    });
    expect(localStorage.setItem).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.setCurrentTime(2);
      vi.advanceTimersByTime(4_999);
      result.current.setCurrentTime(3);
    });
    expect(localStorage.setItem).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1);
      result.current.setCurrentTime(4);
    });
    expect(localStorage.setItem).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.handlePlayingChange(false);
    });
    expect(localStorage.setItem).toHaveBeenCalledTimes(3);
  });

  it("keeps saving periodically while the page is hidden", () => {
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(() => {}));
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    // Hidden without the visibilitychange event, so only the periodic save runs.
    setVisibilityState("hidden");

    act(() => {
      result.current.handlePlayingChange(true);
      result.current.setCurrentTime(1);
    });
    expect(localStorage.getItem(STORAGE_KEY)).toBe("1");

    act(() => {
      vi.advanceTimersByTime(5_000);
      result.current.setCurrentTime(6);
    });
    expect(localStorage.getItem(STORAGE_KEY)).toBe("6");
    // The view is not told while hidden; saving reads the time directly.
    expect(result.current.clock.get()).toBe(6);
  });

  it("tells the server every 15 s while visible and every 60 s while hidden", async () => {
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The restore, with nothing to import.
    expect(fetch).toHaveBeenCalledTimes(1);
    const serverWrites = () =>
      vi.mocked(fetch).mock.calls.filter(([, request]) => request?.method === "PUT").length;
    const playFor = (seconds: number) => {
      act(() => {
        vi.advanceTimersByTime(5_000);
        result.current.setCurrentTime(seconds);
      });
    };

    act(() => {
      result.current.handlePlayingChange(true);
    });
    playFor(5);
    playFor(10);
    // The browser is kept current every 5 s; the server waits for 15 s.
    expect(localStorage.getItem(STORAGE_KEY)).toBe("10");
    expect(serverWrites()).toBe(0);
    playFor(15);
    expect(serverWrites()).toBe(1);

    setVisibilityState("hidden");
    for (let seconds = 20; seconds <= 70; seconds += 5) playFor(seconds);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("70");
    expect(serverWrites()).toBe(1);
    await act(async () => { playFor(75); });
    expect(serverWrites()).toBe(2);

    setVisibilityState("visible");
    playFor(80);
    playFor(85);
    expect(serverWrites()).toBe(2);
    await act(async () => { playFor(90); });
    expect(serverWrites()).toBe(3);
  });

  it("hands the player one time callback for the view's lifetime", () => {
    const { result, rerender } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    const first = result.current.setCurrentTime;
    mocks.session.userId = "user-2";
    rerender();
    expect(result.current.setCurrentTime).toBe(first);
  });

  it("keeps actual-end completion durable without a later unfinished save", async () => {
    const { result, unmount } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      result.current.handleDurationChange(100);
      result.current.setCurrentTime(100);
      result.current.handleAudioEnded(100);
    });
    unmount();

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(COMPLETION_KEY)).toBe("true");
    expect(fetch).toHaveBeenCalledTimes(2);
    const [, completionRequest] = vi.mocked(fetch).mock.calls[1];
    expect(JSON.parse(String(completionRequest?.body))).toMatchObject({
      completed: true,
    });
  });

  it("completes a lifecycle save at the end when the ended event was missed", async () => {
    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      result.current.handleDurationChange(100);
      result.current.setCurrentTime(99.2);
    });
    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(COMPLETION_KEY)).toBe("true");
    expect(fetch).toHaveBeenCalledTimes(2);
    const [, request] = vi.mocked(fetch).mock.calls[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      positionSec: 99.2,
      durationSec: 100,
      completed: true,
    });
  });

  it("keeps a lifecycle save before the end tolerance in progress", async () => {
    const { result } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      result.current.handleDurationChange(100);
      result.current.setCurrentTime(97);
    });
    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(localStorage.getItem(STORAGE_KEY)).toBe("97");
    expect(localStorage.getItem(COMPLETION_KEY)).toBeNull();
    const [, request] = vi.mocked(fetch).mock.calls[1];
    expect(JSON.parse(String(request?.body))).toMatchObject({
      completed: false,
    });
  });

  it("uses the normal expired-session handling on restore and save", async () => {
    const requests = vi.spyOn(api, "fetchJson");
    try {
      const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
      await act(async () => {});
      act(() => result.current.handleSeek(20));
      expect(requests.mock.calls.map(([, options]) => options?.method ?? "GET")).toEqual(["GET", "PUT"]);
      for (const [, options] of requests.mock.calls) {
        expect(options?.skipAuthCheck).not.toBe(true);
      }
    } finally {
      requests.mockRestore();
    }
  });

  it("ignores an earlier failed save after a newer backward seek", async () => {
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {});
    let fail!: (error: Error) => void;
    vi.mocked(fetch).mockClear().mockImplementationOnce(() => new Promise((_, reject) => {
      fail = reject;
    }));
    act(() => result.current.handleSeek(80));
    act(() => result.current.handleSeek(20));
    await act(async () => fail(new TypeError("offline")));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(mocks.queuePlaybackProgress).not.toHaveBeenCalled();
  });

  it("queues later positions once a failed save is queued", async () => {
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {});
    vi.mocked(fetch).mockClear().mockRejectedValueOnce(new TypeError("offline"));
    await act(async () => result.current.handleSeek(80));
    await act(async () => result.current.handleSeek(20));

    // The queue is flushed later; its one row has to hold the latest position.
    expect(mocks.queuePlaybackProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ positionSec: 20 })
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("starts a keepalive when the same position is still saving on pause", async () => {
    const { result } = renderHook(() => useRecordingPlayback(CATALOG_ID, HASH));
    await act(async () => {});
    vi.mocked(fetch).mockClear().mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      result.current.setCurrentTime(91);
      result.current.handlePlayingChange(false);
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(vi.mocked(fetch).mock.calls.map(([, options]) => options?.keepalive)).toEqual([false, true]);
  });

  it("deduplicates equivalent lifecycle saves", async () => {
    const { result, unmount } = renderHook(() =>
      useRecordingPlayback(CATALOG_ID, HASH)
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      result.current.setCurrentTime(91);
    });

    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("beforeunload"));
    });
    unmount();

    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
