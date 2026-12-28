import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { AudioPlayer } from "@/components/player/audio-player";
import { TranscriptContent } from "@/components/transcript/transcript-viewer-content";
import { createPlaybackClock } from "@/lib/playback-clock";
import type { AudioPlayerControls, AudioPlayerHandle, AudioPlayerProps } from "@/components/player/audio-player-types";
import messages from "../../messages/en.json";

vi.mock("@/contexts/service-worker-context", () => ({
  useServiceWorker: () => ({
    isSupported: false,
    postMessage: vi.fn(() => false),
    subscribe: vi.fn(() => () => {}),
  }),
}));

function setup(props: Partial<AudioPlayerProps> = {}) {
  const ref = createRef<AudioPlayerHandle>();
  const tree = (nextProps: Partial<AudioPlayerProps>) => (
    <NextIntlClientProvider locale="en" messages={messages}>
      <AudioPlayer src="https://example.com/audio.mp3" {...nextProps} ref={ref} />
    </NextIntlClientProvider>
  );
  const view = render(tree(props));
  const audio = view.container.querySelector("audio")!;
  let paused = true;
  let rejectPlay = false;
  Object.defineProperty(audio, "paused", { configurable: true, get: () => paused });
  const setReadyState = (value: number) => {
    Object.defineProperty(audio, "readyState", { configurable: true, value });
  };
  const setError = (value: { code: number } | null) => {
    Object.defineProperty(audio, "error", { configurable: true, value });
  };
  audio.play = vi.fn(() => {
    if (rejectPlay) return Promise.reject(new DOMException("Not ready", "NotSupportedError"));
    paused = false;
    audio.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  audio.pause = vi.fn(() => {
    paused = true;
    audio.dispatchEvent(new Event("pause"));
  });
  audio.load = vi.fn(() => {
    setError(null);
    setReadyState(0);
    audio.currentTime = 0;
    paused = true;
  });
  const metadata = () => {
    setReadyState(4);
    Object.defineProperty(audio, "duration", { configurable: true, value: 120 });
    audio.dispatchEvent(new Event("loadedmetadata"));
  };

  return {
    ...view,
    audio,
    handle: () => ref.current!,
    metadata,
    fail: (code = 2) => {
      // The order in Chromium, also on Android, when the connection drops.
      paused = true;
      setError({ code });
      audio.dispatchEvent(new Event("error"));
      audio.dispatchEvent(new Event("pause"));
    },
    // The source fails before metadata, while a play waits for it.
    failFirstLoad: (browser: "Chromium" | "WebKit") => {
      if (browser === "Chromium") paused = true;
      setError({ code: 4 });
      audio.dispatchEvent(new Event("error"));
      if (browser === "Chromium") audio.dispatchEvent(new Event("pause"));
    },
    rejectPlay: (value: boolean) => { rejectPlay = value; },
    rerenderPlayer: (nextProps: Partial<AudioPlayerProps>) => view.rerender(tree({ ...props, ...nextProps })),
  };
}

function setupCustom(props: Partial<AudioPlayerProps> = {}) {
  let controls: AudioPlayerControls;
  const view = setup({
    ...props,
    renderControls: (value) => {
      controls = value;
      return <div data-testid="custom-controls">Segment controls</div>;
    },
  });
  return { ...view, controls: () => controls };
}

function mockMediaSession() {
  const handlers = new Map<MediaSessionAction, () => void>();
  const original = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      playbackState: "none",
      setActionHandler: (action: MediaSessionAction, handler: (() => void) | null) => {
        if (handler) handlers.set(action, handler);
        else handlers.delete(action);
      },
    },
  });
  return {
    handlers,
    restore: () => {
      if (original) Object.defineProperty(navigator, "mediaSession", original);
      else Reflect.deleteProperty(navigator, "mediaSession");
    },
  };
}

const originalLoad = HTMLMediaElement.prototype.load;

beforeAll(() => {
  HTMLMediaElement.prototype.load = () => {};
});

afterAll(() => {
  HTMLMediaElement.prototype.load = originalLoad;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AudioPlayer custom segment controls", () => {
  it("replaces the full controls and keeps the same audio element when the segment changes", () => {
    const { audio, container, queryByTestId, rerenderPlayer } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    expect(queryByTestId("custom-controls")).toBeInTheDocument();
    expect(queryByTestId("audio-play-button")).not.toBeInTheDocument();
    expect(queryByTestId("sleep-timer-button")).not.toBeInTheDocument();
    expect(container.querySelectorAll("audio")).toHaveLength(1);

    rerenderPlayer({ seekTo: 30, seekKey: 1, playbackRange: { start: 30, end: 40 } });
    expect(container.querySelector("audio")).toBe(audio);
    expect(queryByTestId("custom-controls")).toBeInTheDocument();
    expect(queryByTestId("audio-play-button")).not.toBeInTheDocument();
  });

  it.each([false, true])("clamps custom seeks without changing playing=%s and rearms the segment end", async (playing) => {
    const onSeek = vi.fn();
    const onTimeUpdate = vi.fn();
    const { audio, handle, metadata, controls } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
      onSeek,
      onTimeUpdate,
    });
    act(metadata);
    if (playing) await act(async () => handle().play(15));
    const playCalls = vi.mocked(audio.play).mock.calls.length;
    onTimeUpdate.mockClear();
    act(() => controls().seek(1));
    expect(audio.currentTime).toBe(10);
    expect(audio.paused).toBe(!playing);
    expect(audio.play).toHaveBeenCalledTimes(playCalls);
    expect(onSeek).toHaveBeenLastCalledWith(10);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(10);
    expect(onSeek.mock.invocationCallOrder.at(-1)).toBeLessThan(onTimeUpdate.mock.invocationCallOrder.at(-1)!);

    act(() => controls().seek(14));
    if (!playing) await act(async () => handle().play());
    audio.currentTime = 16;
    act(() => fireEvent.timeUpdate(audio));
    expect(audio.paused).toBe(false);
    audio.currentTime = 20.2;
    act(() => fireEvent.timeUpdate(audio));
    expect(audio.currentTime).toBe(20);
    expect(audio.paused).toBe(true);

    act(() => controls().seek(100));
    expect(audio.currentTime).toBe(20);
    expect(onSeek).toHaveBeenLastCalledWith(20);
    expect(audio.paused).toBe(true);
  });

  it.each([undefined, 10])("queues a paused seek before metadata with initial position %s", (seekTo) => {
    const { audio, handle, controls, metadata } = setupCustom({
      seekTo,
      playbackRange: { start: 10, end: 20 },
    });
    act(() => controls().seek(200));
    expect(handle().getCurrentTime()).toBe(20);
    expect(handle().isPlayRequested()).toBe(false);
    act(metadata);
    expect(audio.currentTime).toBe(20);
    expect(audio.play).not.toHaveBeenCalled();
  });

  it.each(["pageshow", "visibilitychange"])("restores the paused segment position after %s instead of a recording-wide position", (event) => {
    const { audio, controls, metadata } = setupCustom({
      recordingHash: "a".repeat(64),
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    act(() => controls().seek(14.5));
    // A suspended tab can return with its media element reset to zero.
    audio.currentTime = 0;
    act(() => {
      if (event === "pageshow") window.dispatchEvent(new Event(event));
      else {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event(event));
      }
    });
    expect(audio.currentTime).toBe(14.5);
    expect(audio.paused).toBe(true);
    expect(audio.play).not.toHaveBeenCalled();
  });

  it("keeps a changed seek position and paused intent through reconnect", async () => {
    vi.useFakeTimers();
    const { audio, handle, controls, metadata, fail } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 12;
    act(fail);
    expect(controls().isReconnecting).toBe(true);
    act(() => handle().pause());
    act(() => controls().seek(18.5));
    act(() => vi.advanceTimersByTime(1_000));
    act(metadata);
    act(() => audio.dispatchEvent(new Event("canplay")));
    expect(handle().getCurrentTime()).toBe(18.5);
    expect(audio.paused).toBe(true);
    expect(handle().isPlayRequested()).toBe(false);
    expect(controls().isReconnecting).toBe(false);
  });

  it("uses Space and arrow keys within the segment and restarts a finished segment", async () => {
    const { audio, controls, metadata } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    act(() => fireEvent.keyDown(document.body, { code: "ArrowLeft" }));
    expect(audio.currentTime).toBe(10);
    act(() => controls().seek(19));
    act(() => fireEvent.keyDown(document.body, { code: "ArrowRight" }));
    expect(audio.currentTime).toBe(20);
    expect(audio.paused).toBe(true);

    await act(async () => fireEvent.keyDown(document.body, { code: "Space" }));
    expect(audio.currentTime).toBe(10);
    expect(audio.paused).toBe(false);
    audio.currentTime = 20.1;
    act(() => fireEvent.timeUpdate(audio));
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(20);
  });

  it("restarts a segment stored past the end of the audio once the audio has ended", async () => {
    const { audio, handle, metadata } = setup({ seekTo: 118, playbackRange: { start: 118, end: 120.5 } });
    act(metadata);
    act(() => {
      audio.currentTime = 120;
      Object.defineProperty(audio, "ended", { configurable: true, value: true });
      audio.dispatchEvent(new Event("ended"));
    });

    await act(async () => handle().play(120.5));

    expect(audio.currentTime).toBe(118);
    expect(audio.play).toHaveBeenCalledOnce();
  });

  it("keeps lock-screen seek and play actions within the segment", async () => {
    const { handlers, restore } = mockMediaSession();
    try {
      const { audio, metadata } = setupCustom({ seekTo: 10, playbackRange: { start: 10, end: 20 } });
      act(metadata);
      act(() => handlers.get("seekbackward")!());
      expect(audio.currentTime).toBe(10);
      act(() => handlers.get("seekforward")!());
      expect(audio.currentTime).toBe(20);
      await act(async () => handlers.get("play")!());
      expect(audio.currentTime).toBe(10);
      expect(audio.paused).toBe(false);
      audio.currentTime = 20.2;
      act(() => fireEvent.timeUpdate(audio));
      expect(audio.currentTime).toBe(20);
      expect(audio.paused).toBe(true);
    } finally {
      restore();
    }
  });

  it("ignores keyboard, media-session and custom playback seeks while no segment range is available", async () => {
    const { handlers, restore } = mockMediaSession();
    try {
      const onSeek = vi.fn();
      const { audio, metadata, controls, handle } = setupCustom({
        playbackRange: { start: 0, end: 0 },
        onSeek,
      });
      act(metadata);
      audio.currentTime = 35;
      await act(async () => {
        fireEvent.keyDown(document.body, { code: "Space" });
        fireEvent.keyDown(document.body, { code: "ArrowLeft" });
        fireEvent.keyDown(document.body, { code: "ArrowRight" });
        handlers.get("play")!();
        handlers.get("seekbackward")!();
        handlers.get("seekforward")!();
        controls().seek(12);
        handle().play(20);
      });
      expect(audio.play).not.toHaveBeenCalled();
      expect(audio.currentTime).toBe(35);
      expect(audio.paused).toBe(true);
      expect(handle().isPlayRequested()).toBe(false);
      expect(onSeek).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("exposes volume, mute and buffering state to the replacement controls", () => {
    const { audio, controls } = setupCustom();
    act(() => controls().setVolume(0.35));
    expect(audio.volume).toBe(0.35);
    expect(controls().volume).toBe(0.35);
    expect(controls().isMuted).toBe(false);
    act(() => controls().toggleMute());
    expect(audio.volume).toBe(0);
    expect(controls().isMuted).toBe(true);
    act(() => controls().toggleMute());
    expect(audio.volume).toBe(0.35);
    expect(controls().isMuted).toBe(false);
    act(() => fireEvent.waiting(audio));
    expect(controls().isBuffering).toBe(true);
    act(() => fireEvent.canPlay(audio));
    expect(controls().isBuffering).toBe(false);
  });

  it("shows full volume on the slider after unmuting a volume dragged to zero", () => {
    const { audio, controls } = setupCustom();
    act(() => controls().setVolume(0));
    expect(controls().isMuted).toBe(true);
    act(() => controls().toggleMute());
    expect(audio.volume).toBe(1);
    expect(controls().volume).toBe(1);
    expect(controls().isMuted).toBe(false);
  });

  it.each([
    { code: 3, withMetadata: true },
    { code: 4, withMetadata: false },
  ])("reports a terminal error $code from before any interaction once playback is requested", async ({ code, withMetadata }) => {
    const { audio, handle, metadata, fail, controls } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    if (withMetadata) act(metadata);
    act(() => fail(code));
    expect(controls().hasError).toBe(false);
    expect(controls().isBuffering).toBe(false);
    await act(async () => handle().play());
    expect(controls().hasError).toBe(true);
    expect(controls().isReconnecting).toBe(false);
    expect(audio.play).not.toHaveBeenCalled();
    expect(handle().isPlayRequested()).toBe(false);
  });

  it("reconnects and plays after a network error from before any interaction once playback is requested", async () => {
    vi.useFakeTimers();
    const { audio, handle, metadata, fail, controls } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    act(() => fail(2));
    expect(controls().isReconnecting).toBe(false);
    await act(async () => handle().play());
    expect(controls().isReconnecting).toBe(true);
    expect(controls().hasError).toBe(false);
    expect(handle().isPlayRequested()).toBe(true);
    act(() => vi.advanceTimersByTime(1_000));
    expect(audio.load).toHaveBeenCalledTimes(1);
    act(metadata);
    await act(async () => audio.dispatchEvent(new Event("canplay")));
    expect(controls().isReconnecting).toBe(false);
    expect(audio.currentTime).toBe(10);
    expect(audio.paused).toBe(false);
  });

  // Repeat region, a word and three seconds back play through a seek request.
  it.each([
    { code: 3, withMetadata: true },
    { code: 4, withMetadata: false },
  ])("reports a terminal error $code from before any interaction when a seek asks to play", ({ code, withMetadata }) => {
    const { audio, handle, metadata, fail, controls, rerenderPlayer } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    if (withMetadata) act(metadata);
    act(() => fail(code));
    rerenderPlayer({ seekTo: 12, seekKey: 1, playbackEnd: 14, autoPlayOnSeek: true });
    expect(controls().hasError).toBe(true);
    expect(controls().isReconnecting).toBe(false);
    expect(audio.play).not.toHaveBeenCalled();
    expect(handle().isPlayRequested()).toBe(false);
    expect(handle().getCurrentTime()).toBe(12);
  });

  it("reconnects and plays the requested part after a network error from before any interaction", async () => {
    vi.useFakeTimers();
    const { audio, handle, metadata, fail, controls, rerenderPlayer } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    act(() => fail(2));
    rerenderPlayer({ seekTo: 12, seekKey: 1, playbackEnd: 14, autoPlayOnSeek: true });
    expect(controls().isReconnecting).toBe(true);
    expect(controls().hasError).toBe(false);
    expect(handle().isPlayRequested()).toBe(true);
    expect(audio.play).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_000));
    act(metadata);
    await act(async () => audio.dispatchEvent(new Event("canplay")));
    expect(controls().isReconnecting).toBe(false);
    expect(audio.currentTime).toBe(12);
    expect(audio.paused).toBe(false);
    audio.currentTime = 14.1;
    act(() => fireEvent.timeUpdate(audio));
    expect(audio.currentTime).toBe(14);
    expect(audio.paused).toBe(true);
  });

  it("ends the loading state of a paused retry once metadata arrives without canplay", async () => {
    const { audio, handle, metadata, fail, controls } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 14.5;
    act(() => fail(3));
    act(() => controls().retry());
    expect(controls().isBuffering).toBe(true);
    act(metadata);
    expect(audio.currentTime).toBe(14.5);
    expect(audio.paused).toBe(true);
    expect(controls().isBuffering).toBe(false);
  });

  it("offers an explicit paused retry after a terminal media failure", async () => {
    const { audio, handle, metadata, fail, controls } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 14.5;
    act(() => fail(3));
    expect(controls().hasError).toBe(true);
    expect(controls().isReconnecting).toBe(false);

    act(() => controls().retry());
    expect(audio.load).toHaveBeenCalledTimes(1);
    expect(handle().getCurrentTime()).toBe(14.5);
    expect(handle().isPlayRequested()).toBe(false);
    expect(controls().hasError).toBe(false);
    act(metadata);
    act(() => fireEvent.canPlay(audio));
    expect(audio.currentTime).toBe(14.5);
    expect(audio.paused).toBe(true);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  // Chromium pauses the failed element and fires `pause` after `error`; WebKit
  // does neither.
  it.each(["Chromium", "WebKit"] as const)("reports once that a first play failed to load in %s, and plays after Retry", async (browser) => {
    const onPlayingChange = vi.fn();
    const { audio, handle, metadata, failFirstLoad, controls } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
      onPlayingChange,
    });
    await act(async () => handle().play());
    expect(onPlayingChange.mock.calls).toEqual([[true]]);

    act(() => failFirstLoad(browser));
    expect(onPlayingChange.mock.calls).toEqual([[true], [false]]);
    expect(controls().hasError).toBe(true);
    expect(controls().isReconnecting).toBe(false);

    act(() => controls().retry());
    expect(audio.load).toHaveBeenCalledTimes(1);
    expect(controls().hasError).toBe(false);
    act(metadata);
    act(() => fireEvent.canPlay(audio));
    expect(audio.paused).toBe(true);
    await act(async () => handle().play());
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(10);
    expect(onPlayingChange).toHaveBeenLastCalledWith(true);
  });

  it("exposes exhausted retries as an error and allows a fresh paused retry", async () => {
    vi.useFakeTimers();
    const { audio, handle, metadata, fail, controls } = setupCustom({
      seekTo: 10,
      playbackRange: { start: 10, end: 20 },
    });
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 14.5;
    act(() => fireEvent.timeUpdate(audio));
    act(fail);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      act(() => vi.advanceTimersByTime(Math.min(1_000 * 2 ** attempt, 30_000)));
      act(() => fail(4));
    }
    expect(controls().isReconnecting).toBe(false);
    expect(controls().hasError).toBe(true);
    act(() => controls().retry());
    expect(controls().hasError).toBe(false);
    expect(handle().getCurrentTime()).toBe(14.5);
    expect(handle().isPlayRequested()).toBe(false);
    act(metadata);
    expect(audio.currentTime).toBe(14.5);
    expect(audio.paused).toBe(true);
  });
});

describe("AudioPlayer external controls", () => {
  it("pauses and resumes at the exact position while preserving the requested excerpt end", async () => {
    const { audio, handle, metadata } = setup({ seekTo: 10.125 });
    act(metadata);
    await act(async () => handle().play(20.875));
    audio.currentTime = 14.375;

    act(() => handle().pause());
    expect(handle().getCurrentTime()).toBe(14.375);
    expect(handle().isPlayRequested()).toBe(false);
    await act(async () => handle().play());
    expect(audio.currentTime).toBe(14.375);
    expect(handle().isPlayRequested()).toBe(true);

    audio.currentTime = 20.9;
    act(() => fireEvent.timeUpdate(audio));
    expect(audio.currentTime).toBe(20.875);
    expect(audio.pause).toHaveBeenCalledTimes(2);
    expect(handle().isPlayRequested()).toBe(false);
  });

  it("cancels autoplay requested before metadata without discarding the pending seek", () => {
    const { audio, handle, metadata } = setup({ seekTo: 12.125, autoPlayOnSeek: true });
    expect(handle().isPlayRequested()).toBe(true);
    act(() => handle().pause());
    expect(handle().isPlayRequested()).toBe(false);

    act(metadata);
    expect(audio.currentTime).toBe(12.125);
    expect(audio.play).not.toHaveBeenCalled();
  });

  it("honors a rapid queued play then pause before metadata arrives", () => {
    const { audio, handle, metadata } = setup({ seekTo: 7.25 });
    act(() => {
      handle().play(15.5);
      expect(handle().isPlayRequested()).toBe(true);
      handle().pause();
      expect(handle().isPlayRequested()).toBe(false);
    });

    act(metadata);
    expect(audio.currentTime).toBe(7.25);
    // The play inside the click is the only one: the pause cancelled the queue.
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(audio.paused).toBe(true);
    expect(handle().isPlayRequested()).toBe(false);
  });

  it("starts playback inside the click even while a seek waits for metadata", async () => {
    const onPlayRequestChange = vi.fn();
    const { audio, handle, metadata, getByTestId } = setup({ seekTo: 31.5, onPlayRequestChange });
    await act(async () => fireEvent.click(getByTestId("audio-play-button")));
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(onPlayRequestChange).toHaveBeenLastCalledWith(true);
    // Until metadata arrives the element reports 0; the handle reports the target.
    expect(handle().getCurrentTime()).toBe(31.5);

    act(metadata);
    expect(audio.currentTime).toBe(31.5);
    expect(audio.paused).toBe(false);
  });

  it("reports the reconnect restore position and a held play request while offline", async () => {
    vi.useFakeTimers();
    const onPlayRequestChange = vi.fn();
    const { audio, handle, metadata, fail } = setup({ onPlayRequestChange });
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 17.75;
    act(fail);
    // Paused by the error, but the reconnect will resume it.
    expect(onPlayRequestChange).toHaveBeenLastCalledWith(true);
    act(() => vi.advanceTimersByTime(1_000));
    expect(audio.currentTime).toBe(0);
    expect(handle().getCurrentTime()).toBe(17.75);

    const playsBefore = vi.mocked(audio.play).mock.calls.length;
    act(() => handle().pause());
    expect(onPlayRequestChange).toHaveBeenLastCalledWith(false);
    await act(async () => handle().play(25));
    // Queued for the reconnect rather than played on the failed element.
    expect(audio.play).toHaveBeenCalledTimes(playsBefore);
    expect(onPlayRequestChange).toHaveBeenLastCalledWith(true);
  });

  describe("after a pause from outside the page, such as a phone call", () => {
    /** Playing at 47 s, then paused by something that is not the player. */
    async function pausedFromOutside() {
      const view = setup({ src: "https://example.com/a.mp3", recordingHash: "a".repeat(64) });
      act(view.metadata);
      await act(async () => view.handle().play());
      view.audio.currentTime = 47;
      act(() => fireEvent.timeUpdate(view.audio));
      act(() => view.audio.pause());
      return view;
    }
    const reset = (audio: HTMLAudioElement) =>
      act(() => {
        audio.load();
        audio.dispatchEvent(new Event("emptied"));
        audio.dispatchEvent(new Event("timeupdate"));
      });

    it("stays paused when the source changes", async () => {
      const { audio, metadata, rerenderPlayer } = await pausedFromOutside();
      await act(async () => rerenderPlayer({ src: "https://example.com/b.mp3" }));
      await act(async () => metadata());
      expect(audio.currentTime).toBe(47);
      expect(audio.paused).toBe(true);
    });

    it("stays paused when the browser's reload fails and reconnects", async () => {
      vi.useFakeTimers();
      const { audio, metadata, fail } = await pausedFromOutside();
      reset(audio);
      act(() => fail());
      act(() => vi.advanceTimersByTime(1_000));
      await act(async () => {
        metadata();
        fireEvent.canPlay(audio);
      });
      expect(audio.currentTime).toBe(47);
      expect(audio.paused).toBe(true);
    });

    it("stays paused when it came between Play and the metadata", async () => {
      const { audio, handle, metadata } = await pausedFromOutside();
      reset(audio);
      await act(async () => handle().play());
      act(() => audio.pause());
      expect(handle().isPlayRequested()).toBe(false);
      await act(async () => metadata());
      expect(audio.currentTime).toBe(47);
      expect(audio.paused).toBe(true);
    });
  });

  describe("the wish to play has one place", () => {
    async function listeningAt47(props: Partial<AudioPlayerProps> = {}) {
      vi.useFakeTimers();
      const view = setup({ src: "https://example.com/a.mp3", recordingHash: "a".repeat(64), ...props });
      act(view.metadata);
      view.audio.currentTime = 47;
      act(() => fireEvent.timeUpdate(view.audio));
      return view;
    }
    const browserReset = (audio: HTMLAudioElement) =>
      act(() => {
        audio.load();
        audio.dispatchEvent(new Event("emptied"));
        audio.dispatchEvent(new Event("timeupdate"));
      });
    const giveUp = (fail: () => void) => {
      // The first error and one for each of the ten retries.
      for (let error = 0; error < 11; error++) {
        act(() => fail());
        act(() => vi.advanceTimersByTime(60_000));
      }
    };

    it("stays paused when the pause came between a reconnect's metadata and canplay", async () => {
      const { audio, handle, metadata, fail } = await listeningAt47();
      browserReset(audio);
      await act(async () => handle().play());
      act(() => fail());
      act(() => vi.advanceTimersByTime(1_000));
      await act(async () => metadata());
      expect(audio.paused).toBe(false);
      act(() => audio.pause());
      expect(handle().isPlayRequested()).toBe(false);
      await act(async () => {
        fireEvent.canPlay(audio);
      });
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(47);
    });

    it("plays nothing when the source changes after the retries gave up, until Play", async () => {
      const { audio, handle, metadata, fail, rerenderPlayer } = await listeningAt47();
      await act(async () => handle().play());
      giveUp(fail);
      expect(handle().isPlayRequested()).toBe(false);
      browserReset(audio);
      await act(async () => rerenderPlayer({ src: "https://example.com/b.mp3" }));
      await act(async () => metadata());
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(47);
      await act(async () => handle().play());
      expect(audio.paused).toBe(false);
    });

    it("reconnects and plays when Play is pressed after the retries gave up", async () => {
      const { audio, handle, metadata, fail } = await listeningAt47();
      await act(async () => handle().play());
      giveUp(fail);
      await act(async () => handle().play());
      expect(handle().isPlayRequested()).toBe(true);
      act(() => vi.advanceTimersByTime(1_000));
      await act(async () => {
        metadata();
        fireEvent.canPlay(audio);
      });
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(47);
    });

    it("forgets a play that the browser refused", async () => {
      const { audio, handle, metadata, rerenderPlayer } = await listeningAt47();
      const play = audio.play;
      const refusal = Object.assign(new Error("No gesture"), { name: "NotAllowedError" });
      audio.play = vi.fn(() => Promise.reject(refusal));
      await act(async () => rerenderPlayer({ seekTo: 60, seekKey: 1, autoPlayOnSeek: true }));
      expect(audio.play).toHaveBeenCalled();
      expect(handle().isPlayRequested()).toBe(false);
      audio.play = play;
      browserReset(audio);
      await act(async () => metadata());
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(60);
    });

    it("keeps a play that worked when an earlier one is refused late", async () => {
      const { audio, handle, metadata, rerenderPlayer } = await listeningAt47();
      const play = audio.play;
      let refuse = () => {};
      audio.play = vi.fn(() => new Promise<void>((_, reject) => {
        refuse = () => reject(Object.assign(new Error("No gesture"), { name: "NotAllowedError" }));
      }));
      await act(async () => rerenderPlayer({ seekTo: 60, seekKey: 1, autoPlayOnSeek: true }));
      audio.play = play;
      await act(async () => handle().play());
      await act(async () => refuse());
      browserReset(audio);
      await act(async () => metadata());
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(60);
    });

    it("keeps a newer play through a lost connection when an earlier one is refused late", async () => {
      const { audio, handle, metadata, fail, rerenderPlayer } = await listeningAt47();
      const play = audio.play;
      let refuse = () => {};
      audio.play = vi.fn(() => new Promise<void>((_, reject) => {
        refuse = () => reject(Object.assign(new Error("No gesture"), { name: "NotAllowedError" }));
      }));
      await act(async () => rerenderPlayer({ seekTo: 60, seekKey: 1, autoPlayOnSeek: true }));
      audio.play = play;
      await act(async () => handle().play());
      act(() => fail());
      await act(async () => refuse());
      act(() => vi.advanceTimersByTime(1_000));
      await act(async () => {
        metadata();
        fireEvent.canPlay(audio);
      });
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(60);
    });

    it.each([0, 1])("drops a queued play for a newer seek that does not ask for it (readyState %s)", async (readyState) => {
      const view = setup({ seekTo: 30, seekKey: 1, autoPlayOnSeek: true });
      const { audio, handle, metadata, rerenderPlayer } = view;
      Object.defineProperty(audio, "readyState", { configurable: true, value: readyState });
      rerenderPlayer({ seekTo: 50, seekKey: 2, autoPlayOnSeek: false });
      expect(handle().isPlayRequested()).toBe(false);
      await act(async () => metadata());
      expect(audio.currentTime).toBe(50);
      browserReset(audio);
      await act(async () => metadata());
      expect(audio.currentTime).toBe(50);
      expect(audio.play).not.toHaveBeenCalled();
    });

    it("keeps playing when a newer seek does not ask for it", async () => {
      const { audio, handle, metadata, rerenderPlayer } = await listeningAt47();
      await act(async () => handle().play());
      rerenderPlayer({ seekTo: 50, seekKey: 2, autoPlayOnSeek: false });
      browserReset(audio);
      await act(async () => metadata());
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(50);
    });

    it("keeps a Play that waits for the audio when a newer seek does not ask for it", async () => {
      const { audio, handle, metadata, rerenderPlayer } = setup({ seekTo: 30, seekKey: 1 });
      await act(async () => handle().play());
      rerenderPlayer({ seekTo: 50, seekKey: 2 });
      await act(async () => metadata());
      browserReset(audio);
      await act(async () => metadata());
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(50);
    });

    it("resumes a reconnect at a newer seek that does not ask to play", async () => {
      const { audio, handle, metadata, fail, rerenderPlayer } = await listeningAt47();
      browserReset(audio);
      await act(async () => handle().play());
      act(() => fail());
      act(() => vi.advanceTimersByTime(1_000));
      rerenderPlayer({ seekTo: 50, seekKey: 2, autoPlayOnSeek: false });
      await act(async () => {
        metadata();
        fireEvent.canPlay(audio);
      });
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(50);
    });

    it("obeys Pause on the lock screen once playback is back during a reconnect", async () => {
      const { handlers, restore } = mockMediaSession();
      try {
        const { audio, handle, metadata, fail } = await listeningAt47();
        browserReset(audio);
        await act(async () => handle().play());
        act(() => fail());
        act(() => vi.advanceTimersByTime(1_000));
        await act(async () => metadata());
        expect(audio.paused).toBe(false);
        act(() => handlers.get("pause")!());
        await act(async () => {
          fireEvent.canPlay(audio);
        });
        expect(audio.paused).toBe(true);
      } finally {
        restore();
      }
    });

    it("goes on playing after a browser reset that stopped the element", async () => {
      const { audio, handle, metadata } = await listeningAt47();
      await act(async () => handle().play());
      browserReset(audio);
      expect(handle().isPlayRequested()).toBe(true);
      await act(async () => metadata());
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(47);
    });
  });

  it("skips from the listener's place before the browser reports its reset", async () => {
    const onSeek = vi.fn();
    const { audio, handle, metadata, getByTestId } = setup({ onSeek });
    act(metadata);
    audio.currentTime = 47;
    act(() => fireEvent.timeUpdate(audio));
    act(() => audio.load());
    expect(handle().getCurrentTime()).toBe(47);
    act(() => {
      fireEvent.click(getByTestId("audio-skip-forward"));
    });
    expect(onSeek).toHaveBeenLastCalledWith(57);
    act(() => {
      audio.dispatchEvent(new Event("emptied"));
    });
    await act(async () => metadata());
    expect(audio.currentTime).toBe(57);
  });

  it("stops asking for playback once the retries gave up on a reset element", async () => {
    vi.useFakeTimers();
    const onPlayRequestChange = vi.fn();
    const { audio, handle, metadata, fail } = setup({ onPlayRequestChange });
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 17.75;
    act(() => {
      fireEvent.timeUpdate(audio);
      handle().pause();
      audio.load();
      audio.dispatchEvent(new Event("emptied"));
      fail();
    });
    await act(async () => handle().play());
    expect(onPlayRequestChange).toHaveBeenLastCalledWith(true);

    for (let attempt = 0; attempt < 10; attempt += 1) {
      act(() => vi.advanceTimersByTime(30_000));
      act(() => fail(4));
    }
    expect(onPlayRequestChange).toHaveBeenLastCalledWith(false);
    expect(handle().getCurrentTime()).toBe(17.75);
  });

  it("returns to the position when the browser resets the audio after the retries gave up", async () => {
    vi.useFakeTimers();
    const { audio, handle, metadata, fail } = setup();
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 17.75;
    act(() => fireEvent.timeUpdate(audio));
    act(() => fail());
    for (let attempt = 0; attempt < 10; attempt += 1) {
      act(() => vi.advanceTimersByTime(30_000));
      act(() => fail(4));
    }

    act(() => {
      audio.load();
      audio.dispatchEvent(new Event("emptied"));
    });
    act(metadata);
    expect(audio.currentTime).toBe(17.75);
    expect(audio.paused).toBe(true);

    await act(async () => handle().play());
    audio.currentTime = 40;
    act(() => fireEvent.timeUpdate(audio));
    expect(handle().getCurrentTime()).toBe(40);
  });

  it.each(["scheduled", "reloading"])(
    "does not automatically resume after an explicit pause during %s recovery",
    async (phase) => {
      vi.useFakeTimers();
      const { audio, handle, metadata, fail } = setup();
      act(metadata);
      await act(async () => handle().play());
      audio.currentTime = 23.375;
      act(fail);
      if (phase === "reloading") act(() => vi.advanceTimersByTime(1_000));

      act(() => handle().pause());
      expect(handle().isPlayRequested()).toBe(false);
      if (phase === "scheduled") act(() => vi.advanceTimersByTime(1_000));
      act(metadata);
      act(() => audio.dispatchEvent(new Event("canplay")));

      expect(audio.currentTime).toBe(23.375);
      expect(audio.play).toHaveBeenCalledTimes(1);
      expect(handle().isPlayRequested()).toBe(false);
    }
  );

  it("re-enables automatic resume when play is requested again during recovery", async () => {
    vi.useFakeTimers();
    const { audio, handle, metadata, fail, rejectPlay } = setup();
    act(metadata);
    await act(async () => handle().play());
    audio.currentTime = 19.625;
    act(fail);
    act(() => vi.advanceTimersByTime(1_000));
    act(() => handle().pause());
    rejectPlay(true);
    await act(async () => handle().play());
    expect(handle().isPlayRequested()).toBe(true);
    expect(audio.paused).toBe(true);
    const attemptsBeforeRecovery = vi.mocked(audio.play).mock.calls.length;

    rejectPlay(false);
    act(metadata);
    await act(async () => audio.dispatchEvent(new Event("canplay")));

    expect(audio.currentTime).toBe(19.625);
    expect(audio.play).toHaveBeenCalledTimes(attemptsBeforeRecovery + 1);
    expect(audio.paused).toBe(false);
    expect(handle().isPlayRequested()).toBe(true);
  });

  it("allows another play attempt after an idle play is blocked by browser policy", async () => {
    const { audio, handle, metadata } = setup();
    act(metadata);
    vi.mocked(audio.play).mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"));

    await act(async () => handle().play());
    expect(audio.paused).toBe(true);
    expect(handle().isPlayRequested()).toBe(false);

    await act(async () => handle().play());
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.paused).toBe(false);
    expect(handle().isPlayRequested()).toBe(true);
  });

  it("reflects the main player's actual play and pause controls through the same handle", async () => {
    const { audio, handle, metadata, getByTestId } = setup();
    act(metadata);
    const button = getByTestId("audio-play-button");
    expect(handle().isPlayRequested()).toBe(false);
    await act(async () => fireEvent.click(button));
    expect(handle().isPlayRequested()).toBe(true);
    expect(button).toHaveAttribute("aria-label", "Pause");

    audio.currentTime = 28.337;
    expect(handle().getCurrentTime()).toBe(28.337);
    act(() => fireEvent.click(button));
    expect(handle().isPlayRequested()).toBe(false);
    expect(button).toHaveAttribute("aria-label", "Play");
    expect(audio.pause).toHaveBeenCalledTimes(1);
  });

  it("pauses with Space after a click on a transcript timestamp", async () => {
    const { audio, handle, metadata } = setup();
    act(metadata);
    await act(async () => handle().play());
    const onSeek = vi.fn();
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <TranscriptContent
          transcript={{ backend: "whisperx", segments: [{ start: 15, end: 20, text: "Good evening." }] }}
          clock={createPlaybackClock(0)}
          onSeek={onSeek}
          showTimestamps
        />
      </NextIntlClientProvider>
    );

    await userEvent.click(screen.getByRole("button", { name: /00:00:15/ }));
    await userEvent.keyboard(" ");
    expect(onSeek.mock.calls).toEqual([[15]]);
    expect(audio.pause).toHaveBeenCalledTimes(1);

    // Enter still presses the focused timestamp.
    await userEvent.keyboard("{Enter}");
    expect(onSeek).toHaveBeenCalledTimes(2);
  });

  it("leaves Space on an opted-in button to its native action and keeps body Space playback shortcuts", async () => {
    const { audio, handle, metadata, container } = setup();
    act(metadata);
    const nativeArea = document.createElement("div");
    nativeArea.setAttribute("data-native-space", "");
    const externalButton = document.createElement("button");
    externalButton.type = "button";
    externalButton.textContent = "Play segment";
    nativeArea.append(externalButton);
    container.append(nativeArea);
    externalButton.focus();
    expect(document.activeElement).toBe(externalButton);
    const buttonSpace = new KeyboardEvent("keydown", {
      key: " ", code: "Space", bubbles: true, cancelable: true,
    });

    act(() => externalButton.dispatchEvent(buttonSpace));
    expect(buttonSpace.defaultPrevented).toBe(false);
    expect(audio.play).not.toHaveBeenCalled();
    expect(handle().isPlayRequested()).toBe(false);

    externalButton.blur();
    const bodySpace = new KeyboardEvent("keydown", {
      key: " ", code: "Space", bubbles: true, cancelable: true,
    });
    await act(async () => { document.body.dispatchEvent(bodySpace); });
    expect(bodySpace.defaultPrevented).toBe(true);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(handle().isPlayRequested()).toBe(true);
  });

  it.each(["before", "after"])(
    "resumes from the reconnect position after a pause during reload, %s metadata returns",
    async (stage) => {
      vi.useFakeTimers();
      const { audio, handle, metadata, fail } = setup({ seekTo: 10 });
      act(metadata);
      await act(async () => handle().play(30));
      audio.currentTime = 23.375;
      act(fail);
      act(() => vi.advanceTimersByTime(1_000));
      act(() => handle().pause());
      // The reload has emptied the element; metadata may already be back
      // while the data needed to recover is not.
      if (stage === "after") act(metadata);
      expect(audio.currentTime).toBe(0);
      expect(handle().getCurrentTime()).toBe(23.375);

      await act(async () => handle().play(30));
      if (stage === "before") act(metadata);
      await act(async () => audio.dispatchEvent(new Event("canplay")));
      expect(audio.currentTime).toBe(23.375);
      expect(audio.paused).toBe(false);
    }
  );

  it("keeps Space as play/pause on a focused player button", async () => {
    const { audio, handle, metadata, getAllByRole } = setup();
    act(metadata);
    const [skip] = getAllByRole("button", { name: messages.player.skipForward });
    skip.focus();
    expect(document.activeElement).toBe(skip);
    const space = new KeyboardEvent("keydown", {
      key: " ", code: "Space", bubbles: true, cancelable: true,
    });
    await act(async () => { skip.dispatchEvent(space); });
    expect(space.defaultPrevented).toBe(true);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(handle().isPlayRequested()).toBe(true);
  });
});
