import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { StrictMode, useEffect } from "react";
import { render, act, fireEvent } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import english from "../../messages/en.json";
import { AudioPlayer } from "@/components/player/audio-player";
import { SleepTimerProvider, useSleepTimer } from "@/contexts/sleep-timer-context";

// Mock the service worker context
vi.mock("@/contexts/service-worker-context", () => ({
  useServiceWorker: () => ({
    isSupported: false,
    isRegistered: false,
    isReady: false,
    updateAvailable: false,
    updateReady: false,
    error: null,
    wasDismissed: false,
    applyState: "idle",
    blockedReasons: [],
    applyUpdate: vi.fn(),
    dismissUpdate: vi.fn(),
    postMessage: vi.fn(() => false),
    subscribe: vi.fn(() => () => {}),
  }),
}));

const messages = {
  player: {
    ...english.player,
    play: "Play",
    pause: "Pause",
    skipBack: "Skip back",
    skipForward: "Skip forward",
    mute: "Mute",
    unmute: "Unmute",
    speed: "Playback speed",
    progress: "Playback progress",
    volume: "Volume",
    waveform: "Toggle waveform",
    keyboardHints: "Hints",
    keyboardHintBookmark: "B: bookmark",
    bookmark: "Bookmark this moment (B)",
    reconnecting: "Reconnecting...",
  },
};

interface RenderPlayerOptions {
  src?: string;
  recordingHash?: string;
  seekTo?: number;
  seekKey?: number;
  playbackEnd?: number;
  autoPlayOnSeek?: boolean;
  knownDuration?: number;
  onTimeUpdate?: (time: number) => void;
  onSeek?: (time: number) => void;
  onBookmark?: () => void;
  onPlayRequestChange?: (requested: boolean) => void;
  strictMode?: boolean;
}

function playerElement(options: RenderPlayerOptions = {}) {
  const {
    src = "https://example.com/audio.mp3",
    recordingHash,
    seekTo,
    seekKey,
    playbackEnd,
    autoPlayOnSeek,
    knownDuration,
    onTimeUpdate,
    onSeek,
    onBookmark,
    onPlayRequestChange,
  } = options;
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      <AudioPlayer
        src={src}
        recordingHash={recordingHash}
        progressOwnerId="u1"
        seekTo={seekTo}
        seekKey={seekKey}
        playbackEnd={playbackEnd}
        autoPlayOnSeek={autoPlayOnSeek}
        knownDuration={knownDuration}
        onTimeUpdate={onTimeUpdate}
        onSeek={onSeek}
        onBookmark={onBookmark}
        onPlayRequestChange={onPlayRequestChange}
      />
    </NextIntlClientProvider>
  );
}

function renderPlayer(options: RenderPlayerOptions = {}) {
  const utils = render(playerElement(options), {
    wrapper: options.strictMode ? StrictMode : undefined,
  });

  const audio = utils.container.querySelector("audio");
  if (!audio) {
    throw new Error("Audio element not found");
  }

  return { ...utils, audio };
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

function mockReadyState(audio: HTMLAudioElement, state: number) {
  Object.defineProperty(audio, "readyState", {
    value: state,
    configurable: true,
    writable: true,
  });
}

function setAudioError(audio: HTMLAudioElement, code: number) {
  Object.defineProperty(audio, "error", {
    value: { code },
    configurable: true,
  });
}

// load() clears the element's error; a retry that recovers on its own does too.
function clearAudioError(audio: HTMLAudioElement) {
  Object.defineProperty(audio, "error", { value: null, configurable: true });
}

function mockPaused(audio: HTMLAudioElement, initial: boolean) {
  let paused = initial;
  Object.defineProperty(audio, "paused", {
    get: () => paused,
    configurable: true,
  });
  return (value: boolean) => {
    paused = value;
  };
}

// jsdom does not implement load(), which the player calls when it unmounts.
// A plain stub rather than a spy, which some suites here restore after each test.
const originalLoad = HTMLMediaElement.prototype.load;

beforeAll(() => {
  HTMLMediaElement.prototype.load = () => {};
});

afterAll(() => {
  HTMLMediaElement.prototype.load = originalLoad;
});

afterEach(() => {
  localStorage.clear();
  setVisibilityState("visible");
});

beforeEach(() => {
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
});

describe("AudioPlayer play/pause controls", () => {
  it("calls play() when play button is clicked", async () => {
    const { audio, container } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;

    const playButton = container.querySelector(
      '[data-testid="audio-play-button"]'
    ) as HTMLButtonElement;

    expect(playButton.getAttribute("aria-label")).toBe("Play");

    await act(async () => {
      playButton.click();
    });

    expect(playMock).toHaveBeenCalledTimes(1);
  });

  it("calls pause() when pause button is clicked", async () => {
    const { audio, container } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    const pauseMock = vi.fn();
    audio.play = playMock;
    audio.pause = pauseMock;

    const playButton = container.querySelector(
      '[data-testid="audio-play-button"]'
    ) as HTMLButtonElement;

    // Start playing
    await act(async () => {
      playButton.click();
    });

    // Simulate the audio element firing play event
    await act(async () => {
      audio.dispatchEvent(new Event("play"));
    });

    expect(playButton.getAttribute("aria-label")).toBe("Pause");

    // Click to pause
    await act(async () => {
      playButton.click();
    });

    expect(pauseMock).toHaveBeenCalledTimes(1);
  });

  it("updates aria-label based on playing state", async () => {
    const { audio, container } = renderPlayer();
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.pause = vi.fn();

    const playButton = container.querySelector(
      '[data-testid="audio-play-button"]'
    ) as HTMLButtonElement;

    expect(playButton.getAttribute("aria-label")).toBe("Play");

    // Simulate play event
    await act(async () => {
      audio.dispatchEvent(new Event("play"));
    });

    expect(playButton.getAttribute("aria-label")).toBe("Pause");

    // Simulate pause event
    await act(async () => {
      audio.dispatchEvent(new Event("pause"));
    });

    expect(playButton.getAttribute("aria-label")).toBe("Play");
  });
});

describe("AudioPlayer bookmark button", () => {
  it("has no bookmark button or hint where bookmarks are not offered", () => {
    const { queryAllByTestId, getByText } = renderPlayer();

    expect(queryAllByTestId("audio-bookmark")).toHaveLength(0);
    expect(getByText("Hints")).toBeTruthy();
  });

  it("bookmarks the current moment from its button, on phone and desktop layouts", () => {
    const onBookmark = vi.fn();
    const { getAllByTestId, getByText } = renderPlayer({ onBookmark });

    // One button in the desktop row and one in the phone row; CSS shows one of them.
    const buttons = getAllByTestId("audio-bookmark");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAccessibleName("Bookmark this moment (B)");
    fireEvent.click(buttons[1]);
    expect(onBookmark).toHaveBeenCalledTimes(1);
    expect(getByText("Hints · B: bookmark")).toBeTruthy();
  });
});

describe("AudioPlayer skip controls", () => {
  it("skips backward 10 seconds when skip back button is clicked", async () => {
    const onSeek = vi.fn();
    const { audio, container } = renderPlayer({ onSeek });
    audio.currentTime = 30;

    const skipBackButton = container.querySelector(
      '[data-testid="audio-skip-backward"]'
    ) as HTMLButtonElement;

    await act(async () => {
      skipBackButton.click();
    });

    expect(audio.currentTime).toBe(20);
    expect(onSeek).toHaveBeenCalledWith(20);
  });

  it("skips forward 10 seconds when skip forward button is clicked", async () => {
    const onSeek = vi.fn();
    const { audio, container } = renderPlayer({ onSeek });
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });

    // Fire loadedmetadata to update component state
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    audio.currentTime = 30;

    const skipForwardButton = container.querySelector(
      '[data-testid="audio-skip-forward"]'
    ) as HTMLButtonElement;

    await act(async () => {
      skipForwardButton.click();
    });

    expect(audio.currentTime).toBe(40);
    expect(onSeek).toHaveBeenCalledWith(40);
  });

  it("skips forward from the current position while the duration is unknown", async () => {
    const { audio, container } = renderPlayer();
    audio.currentTime = 30;

    await act(async () => {
      (container.querySelector('[data-testid="audio-skip-forward"]') as HTMLButtonElement).click();
    });

    expect(audio.currentTime).toBe(40);
  });

  it("does not skip backward below 0", async () => {
    const { audio, container } = renderPlayer();
    audio.currentTime = 5;

    const skipBackButton = container.querySelector(
      '[data-testid="audio-skip-backward"]'
    ) as HTMLButtonElement;

    await act(async () => {
      skipBackButton.click();
    });

    expect(audio.currentTime).toBe(0);
  });

  it("does not skip forward beyond duration", async () => {
    const { audio, container } = renderPlayer();
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });

    // Fire loadedmetadata to update component state
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    audio.currentTime = 95;

    const skipForwardButton = container.querySelector(
      '[data-testid="audio-skip-forward"]'
    ) as HTMLButtonElement;

    await act(async () => {
      skipForwardButton.click();
    });

    expect(audio.currentTime).toBe(100);
  });
});

describe("AudioPlayer bounded playback", () => {
  it("stops at the linked end once and allows continued playback", () => {
    const onTimeUpdate = vi.fn();
    const { audio } = renderPlayer({ playbackEnd: 20, onTimeUpdate });
    const pauseMock = vi.fn();
    audio.pause = pauseMock;

    audio.currentTime = 20.4;
    fireEvent.timeUpdate(audio);

    expect(pauseMock).toHaveBeenCalledTimes(1);
    expect(audio.currentTime).toBe(20);
    expect(onTimeUpdate).toHaveBeenCalledWith(20);

    audio.currentTime = 21;
    fireEvent.timeUpdate(audio);

    expect(pauseMock).toHaveBeenCalledTimes(1);
  });

  describe("between timeupdates, with a check every frame while playing", () => {
    // Pending frames by id. Cancelling removes one, as in a browser: a check
    // that is dropped and not restarted must leave nothing here.
    const frames = new Map<number, FrameRequestCallback>();

    beforeEach(() => {
      let lastId = 0;
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        frames.set(++lastId, callback);
        return lastId;
      });
      vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      frames.clear();
    });

    function runFrame() {
      const pending = [...frames.values()];
      frames.clear();
      act(() => pending.forEach((callback) => callback(0)));
    }

    async function startPlaying() {
      const { audio, unmount } = renderPlayer({ playbackEnd: 20 });
      const setPaused = mockPaused(audio, false);
      const pauseMock = vi.fn(() => setPaused(true));
      audio.pause = pauseMock;
      frames.clear();
      audio.currentTime = 19.9;
      await act(async () => {
        audio.dispatchEvent(new Event("play"));
      });
      return { audio, unmount, setPaused, pauseMock };
    }

    it("stops at the linked end", async () => {
      const { audio, pauseMock } = await startPlaying();
      expect(frames.size).toBe(1);

      // Still short of the end: the check asks for the next frame.
      runFrame();
      expect(pauseMock).not.toHaveBeenCalled();
      expect(frames.size).toBe(1);

      // The audio runs past the end before the first timeupdate.
      audio.currentTime = 20.05;
      runFrame();
      expect(pauseMock).toHaveBeenCalledTimes(1);
      expect(audio.currentTime).toBe(20);
      await act(async () => {
        audio.dispatchEvent(new Event("pause"));
      });
      expect(frames.size).toBe(0);
    });

    it("stops checking when paused", async () => {
      const { audio, setPaused } = await startPlaying();
      expect(frames.size).toBe(1);

      setPaused(true);
      await act(async () => {
        audio.dispatchEvent(new Event("pause"));
      });
      expect(frames.size).toBe(0);
    });

    it("stops checking when the player unmounts", async () => {
      const { unmount } = await startPlaying();
      expect(frames.size).toBe(1);

      unmount();
      expect(frames.size).toBe(0);
    });
  });

  it("stops again when the same excerpt is requested again", () => {
    const { audio, rerender } = renderPlayer({ seekTo: 10, seekKey: 1, playbackEnd: 20 });
    mockReadyState(audio, 4);
    const pauseMock = vi.fn();
    audio.pause = pauseMock;

    audio.currentTime = 20.2;
    fireEvent.timeUpdate(audio);
    expect(pauseMock).toHaveBeenCalledTimes(1);

    // The correction page replays a span or a region with the same end.
    rerender(playerElement({ seekTo: 10, seekKey: 2, playbackEnd: 20 }));
    audio.currentTime = 20.3;
    fireEvent.timeUpdate(audio);
    expect(pauseMock).toHaveBeenCalledTimes(2);
    expect(audio.currentTime).toBe(20);
  });

  it("does not resume a finished linked excerpt after an error recovery", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer({ playbackEnd: 20 });
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;
    audio.pause = vi.fn(() => {
      audio.dispatchEvent(new Event("pause"));
    });

    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });
    await act(async () => {
      audio.dispatchEvent(new Event("play"));
    });
    expect(playMock).toHaveBeenCalledTimes(1);

    // The excerpt reaches its linked end and stops on its own.
    audio.currentTime = 20.4;
    await act(async () => {
      fireEvent.timeUpdate(audio);
    });

    const setPaused = mockPaused(audio, true);
    setAudioError(audio, 2);
    await act(async () => {
      audio.dispatchEvent(new Event("error"));
    });
    setPaused(true);
    clearAudioError(audio);
    await act(async () => {
      audio.dispatchEvent(new Event("canplay"));
    });

    expect(playMock).toHaveBeenCalledTimes(1);
  });

  it("disarms the linked end after a manual skip", async () => {
    const { audio, container } = renderPlayer({ playbackEnd: 20 });
    const pauseMock = vi.fn();
    audio.pause = pauseMock;
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });

    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    audio.currentTime = 10;
    const skipForwardButton = container.querySelector(
      '[data-testid="audio-skip-forward"]'
    ) as HTMLButtonElement;

    await act(async () => {
      skipForwardButton.click();
    });

    audio.currentTime = 25;
    fireEvent.timeUpdate(audio);

    expect(pauseMock).not.toHaveBeenCalled();
  });
});

describe("AudioPlayer retry logic", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    { phase: "scheduled", external: false, target: 50 },
    { phase: "scheduled", external: true, target: 0 },
    // The reload empties the element to 0; a skip still starts from the 40 s
    // the listener was at, not from 0.
    { phase: "reloading", external: false, target: 50 },
    { phase: "reloading", external: true, target: 50 },
    { phase: "reloading", external: true, target: 0 },
  ])("retains a later seek to $target during $phase recovery (external $external)", async ({ phase, external, target }) => {
    vi.useFakeTimers();
    const { audio, container, rerender } = renderPlayer();
    let paused = true;
    Object.defineProperty(audio, "paused", { configurable: true, get: () => paused });
    audio.play = vi.fn(async () => { paused = false; });
    await loadMetadata(audio);
    await act(async () => {
      fireEvent.click(container.querySelector('button[aria-label="Play"]')!);
      audio.dispatchEvent(new Event("play"));
    });
    audio.currentTime = 40;
    // A failed element is paused, and so is one that loads again.
    paused = true;
    setAudioError(audio, 2);
    await act(async () => { audio.dispatchEvent(new Event("error")); });

    if (phase === "reloading") {
      await act(async () => { vi.advanceTimersByTime(1000); });
      audio.currentTime = 0;
      mockReadyState(audio, 0);
    }
    if (external) {
      rerender(playerElement({ seekTo: target, seekKey: 1 }));
    } else {
      await act(async () => {
        fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
      });
    }
    await loadMetadata(audio);
    // Simulate the decoder reporting its old position as recovery completes;
    // a request to zero must still be restored, not treated as no request.
    audio.currentTime = 25;
    if (phase === "scheduled") {
      // The connection is still down, so a canplay on the errored element is
      // the seek landing in buffered data, not recovery: the timer stays.
      await act(async () => { audio.dispatchEvent(new Event("canplay")); });
      expect(audio.play).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await act(async () => { vi.advanceTimersByTime(1000); });
      clearAudioError(audio);
      await loadMetadata(audio);
      audio.currentTime = 25;
    }
    await act(async () => { audio.dispatchEvent(new Event("canplay")); });
    expect(audio.currentTime).toBe(target);
    expect(audio.paused).toBe(false);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips backward from the interrupted position while reloading", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer();
    audio.play = vi.fn().mockResolvedValue(undefined);
    await loadMetadata(audio);
    await act(async () => {
      fireEvent.click(container.querySelector('button[aria-label="Play"]')!);
    });
    audio.currentTime = 40;
    setAudioError(audio, 2);
    await act(async () => { audio.dispatchEvent(new Event("error")); });
    await act(async () => { vi.advanceTimersByTime(1000); });
    audio.currentTime = 0;
    mockReadyState(audio, 0);
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-backward"]')!);
    });
    await loadMetadata(audio);
    await act(async () => { audio.dispatchEvent(new Event("canplay")); });
    expect(audio.currentTime).toBe(30);
  });

  it("does not treat a canplay from a seek into buffered data as recovery while the error is set", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer();
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.load = vi.fn();
    await loadMetadata(audio);
    await act(async () => {
      fireEvent.click(container.querySelector('button[aria-label="Play"]')!);
    });
    setAudioError(audio, 2);
    await act(async () => { audio.dispatchEvent(new Event("error")); });
    expect(vi.getTimerCount()).toBe(1);

    // The connection is down but the element still has buffered data: seeking
    // into it fires canplay on the still-errored element.
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
    });
    await act(async () => { audio.dispatchEvent(new Event("canplay")); });

    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // The pending retry still fires at its original deadline, and when the
    // reload fails the next attempt keeps counting (2 s, not a fresh 1 s).
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(audio.load).toHaveBeenCalledTimes(1);
    setAudioError(audio, 2);
    await act(async () => { audio.dispatchEvent(new Event("error")); });
    await act(async () => { vi.advanceTimersByTime(1999); });
    expect(audio.load).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(audio.load).toHaveBeenCalledTimes(2);
  });

  it("keeps the existing retry deadline when the user seeks", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer();
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.load = vi.fn();
    await loadMetadata(audio);
    await act(async () => {
      fireEvent.click(container.querySelector('button[aria-label="Play"]')!);
    });
    setAudioError(audio, 2);
    await act(async () => { audio.dispatchEvent(new Event("error")); });
    await act(async () => { vi.advanceTimersByTime(500); });
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
    });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(audio.load).toHaveBeenCalledTimes(1);
  });

  it("restores a seek queued before metadata when recovery completes", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer({ seekTo: 30, seekKey: 1 });
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.load = vi.fn();
    await act(async () => {
      fireEvent.click(container.querySelector('button[aria-label="Play"]')!);
    });
    // The element reports 0 until metadata loads; the error must not save that.
    setAudioError(audio, 2);
    await act(async () => { audio.dispatchEvent(new Event("error")); });
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(audio.load).toHaveBeenCalledTimes(1);
    await loadMetadata(audio);
    expect(audio.currentTime).toBe(30);
    await act(async () => { audio.dispatchEvent(new Event("canplay")); });
    expect(audio.currentTime).toBe(30);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-arms the retry when a recovery and a new error land in one batch", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer();
    const loadMock = vi.fn();
    audio.load = loadMock;
    audio.play = vi.fn().mockResolvedValue(undefined);
    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    setAudioError(audio, 2);
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // While the retry waits, the browser recovers on its own (cancelling the
    // timer) and fails again before React re-renders: phase, attempt and
    // delay come out exactly as before, so only the new schedule id re-arms.
    act(() => {
      clearAudioError(audio);
      audio.dispatchEvent(new Event("canplay"));
      setAudioError(audio, 2);
      audio.dispatchEvent(new Event("error"));
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(loadMock).toHaveBeenCalledTimes(1);
  });

  it("deduplicates errors while retry is pending and continues retry chain", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const { audio, container } = renderPlayer();
    const loadMock = vi.fn();
    audio.load = loadMock;
    // Mock play() to return a resolved promise (prevents unhandled rejection)
    audio.play = vi.fn().mockResolvedValue(undefined);

    // Simulate user clicking play to enable retry logic
    // (retry only activates after user-initiated playback)
    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    setAudioError(audio, 2);

    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(loadMock).toHaveBeenCalledTimes(1);

    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
  });

  it("restores position and resumes playback after reconnection", async () => {
    vi.useFakeTimers();

    const { audio, container } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    // Mock play() before any user interaction
    audio.play = playMock;

    // Simulate user clicking play to enable retry logic
    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    // play() called once from button click
    expect(playMock).toHaveBeenCalledTimes(1);

    // Set up the state: was playing (paused=false) at position 42
    const setPaused = mockPaused(audio, false);
    setAudioError(audio, 2);
    audio.currentTime = 42;

    await act(async () => {
      audio.dispatchEvent(new Event("error"));
    });

    // After error, audio is reset and the browser recovers on its own
    audio.currentTime = 0;
    setPaused(true);
    clearAudioError(audio);

    await act(async () => {
      audio.dispatchEvent(new Event("canplay"));
    });

    expect(audio.currentTime).toBe(42);
    // play() called again on reconnection (total 2: initial + reconnect)
    expect(playMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resumes after reconnection when the browser paused the element before reporting the error", async () => {
    vi.useFakeTimers();

    const { audio, container } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;

    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });
    await act(async () => {
      audio.dispatchEvent(new Event("play"));
    });
    expect(playMock).toHaveBeenCalledTimes(1);

    // Chrome fires `pause` and then `error` when a paused network stream dies
    // (for example when the connection is lost after a download completed).
    const setPaused = mockPaused(audio, true);
    setAudioError(audio, 2);
    audio.currentTime = 12;
    await act(async () => {
      audio.dispatchEvent(new Event("pause"));
      audio.dispatchEvent(new Event("error"));
    });

    audio.currentTime = 0;
    setPaused(true);
    clearAudioError(audio);
    await act(async () => {
      audio.dispatchEvent(new Event("canplay"));
    });

    expect(audio.currentTime).toBe(12);
    expect(playMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["WebKit, where a failed element is not paused", true, 1],
    ["Chromium, where the failure itself pauses it", false, 2],
  ])("tells a pause during the wait from the failure: %s", async (_browser, failedWhilePlaying, plays) => {
    vi.useFakeTimers();
    const onPlayRequestChange = vi.fn();
    const { audio, getByRole } = renderPlayer({ onPlayRequestChange });
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;
    await act(async () => getByRole("button", { name: "Play" }).click());
    const setPaused = mockPaused(audio, false);
    await act(async () => audio.dispatchEvent(new Event("play")));

    audio.currentTime = 47;
    setAudioError(audio, 2);
    setPaused(!failedWhilePlaying);
    await act(async () => audio.dispatchEvent(new Event("error")));
    // In WebKit a phone call or another app, in Chromium the failure.
    setPaused(true);
    await act(async () => audio.dispatchEvent(new Event("pause")));
    expect(onPlayRequestChange).toHaveBeenLastCalledWith(!failedWhilePlaying);

    clearAudioError(audio);
    audio.currentTime = 0;
    await act(async () => audio.dispatchEvent(new Event("canplay")));
    expect(audio.currentTime).toBe(47);
    expect(playMock).toHaveBeenCalledTimes(plays);
  });

  it.each([
    ["the reload emptied the element", ["emptied", "canplay"]],
    ["the audio went on by itself", ["canplay"]],
  ])("resumes when a later failure pauses the element before it is reported, after %s", async (_recovery, events) => {
    vi.useFakeTimers();
    const { audio, getByRole } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;
    await act(async () => getByRole("button", { name: "Play" }).click());
    const setPaused = mockPaused(audio, false);
    await act(async () => audio.dispatchEvent(new Event("play")));

    // The first failure leaves the element unpaused.
    setAudioError(audio, 2);
    await act(async () => audio.dispatchEvent(new Event("error")));
    clearAudioError(audio);
    await act(async () => {
      for (const event of events) audio.dispatchEvent(new Event(event));
    });

    setAudioError(audio, 2);
    setPaused(true);
    await act(async () => {
      audio.dispatchEvent(new Event("pause"));
      audio.dispatchEvent(new Event("error"));
    });
    clearAudioError(audio);
    await act(async () => audio.dispatchEvent(new Event("canplay")));
    expect(playMock).toHaveBeenCalledTimes(2);
  });

  it("does not resume after reconnection when the listener had paused deliberately", async () => {
    vi.useFakeTimers();

    const { audio, container } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;
    audio.pause = vi.fn(() => {
      audio.dispatchEvent(new Event("pause"));
    });

    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });
    await act(async () => {
      audio.dispatchEvent(new Event("play"));
    });
    const pauseButton = container.querySelector('button[aria-label="Pause"]') as HTMLButtonElement | null;
    await act(async () => {
      pauseButton?.click();
    });

    const setPaused = mockPaused(audio, true);
    setAudioError(audio, 2);
    await act(async () => {
      audio.dispatchEvent(new Event("error"));
    });
    setPaused(true);
    clearAudioError(audio);
    await act(async () => {
      audio.dispatchEvent(new Event("canplay"));
    });

    expect(playMock).toHaveBeenCalledTimes(1);
  });

  it("opens the debug log with the initial source's transport", () => {
    const { getAllByRole, getByText } = renderPlayer({
      src: "/api/catalogs/c/recordings/abc/audio?source=listening&local=1",
    });

    fireEvent.click(getAllByRole("button", { name: /Playback diagnostics/ })[0]);

    expect(getByText("Source: worker-cache")).toBeInTheDocument();
  });

  it("keeps position and playback when the same recording switches to a local source", async () => {
    const hash = "a".repeat(64);
    const networkSrc = `/api/catalogs/cat/recordings/${hash}/audio`;
    const utils = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <AudioPlayer src={networkSrc} recordingHash={hash} />
      </NextIntlClientProvider>
    );
    const audio = utils.container.querySelector("audio") as HTMLAudioElement;
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;
    audio.pause = vi.fn();
    mockReadyState(audio, 4);

    const playButton = utils.container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });
    await act(async () => {
      audio.dispatchEvent(new Event("play"));
    });
    audio.currentTime = 30;
    await act(async () => {
      audio.dispatchEvent(new Event("timeupdate"));
    });

    // The element resets for the new src before effects run.
    audio.currentTime = 0;
    await act(async () => {
      utils.rerender(
        <NextIntlClientProvider locale="en" messages={messages}>
          <AudioPlayer src={`${networkSrc}?local=1`} recordingHash={hash} />
        </NextIntlClientProvider>
      );
    });
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    expect(audio.currentTime).toBe(30);
    expect(playMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry MEDIA_ERR_SRC_NOT_SUPPORTED when metadata never loaded", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const { audio, container } = renderPlayer();
    audio.load = vi.fn();
    audio.play = vi.fn().mockResolvedValue(undefined);

    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    const scheduledBefore = setTimeoutSpy.mock.calls.length;

    setAudioError(audio, 4);

    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // No retry timer should be scheduled because metadata never loaded.
    expect(setTimeoutSpy.mock.calls.length).toBe(scheduledBefore);
  });

  it("retries MEDIA_ERR_SRC_NOT_SUPPORTED once metadata has loaded", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const { audio, container } = renderPlayer();
    audio.load = vi.fn();
    audio.play = vi.fn().mockResolvedValue(undefined);

    const playButton = container.querySelector('button[aria-label="Play"]') as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    // Metadata loads successfully before the error — proves format is supported.
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    const scheduledBefore = setTimeoutSpy.mock.calls.length;

    setAudioError(audio, 4);

    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // One retry should have been scheduled.
    expect(setTimeoutSpy.mock.calls.length).toBe(scheduledBefore + 1);
  });

  it("cancels the retry timer synchronously on recovery", async () => {
    // Regression: the retry timer used to live in the effect's local
    // closure. A canplay arriving before the timer elapsed dispatched
    // RECOVERED but didn't cancel the pending timer until the effect
    // re-ran on the next render — the stale callback could still fire and
    // call audio.load() on recovered audio.
    vi.useFakeTimers();

    const { audio, container } = renderPlayer();
    const loadMock = vi.fn();
    audio.load = loadMock;
    audio.play = vi.fn().mockResolvedValue(undefined);

    const playButton = container.querySelector(
      'button[aria-label="Play"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    setAudioError(audio, 2);
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // Before the retry timer elapses, the browser recovers on its own.
    clearAudioError(audio);
    await act(async () => {
      audio.dispatchEvent(new Event("canplay"));
    });

    // Advance past when the retry would have fired. If the timer wasn't
    // cancelled, audio.load() would be called here.
    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(loadMock).not.toHaveBeenCalled();
  });

  it("cancels the retry timer synchronously on src change", async () => {
    vi.useFakeTimers();

    const { audio, container, rerender } = renderPlayer();
    const loadMock = vi.fn();
    audio.load = loadMock;
    audio.play = vi.fn().mockResolvedValue(undefined);

    const playButton = container.querySelector(
      'button[aria-label="Play"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    setAudioError(audio, 2);
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // Navigate to a different src while the retry timer is still pending.
    rerender(
      <NextIntlClientProvider locale="en" messages={messages}>
        <AudioPlayer src="https://example.com/other.mp3" />
      </NextIntlClientProvider>
    );

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    // A stale timer firing would call audio.load() on the new element.
    expect(loadMock).not.toHaveBeenCalled();
  });

  it("does not fire a stale retry timer against a different src", async () => {
    // Regression: between React committing a new <audio src=...> value and
    // the src-change useEffect running to dispatch RESET, an already-queued
    // retry timer could fire and call audio.load() on the new element. This
    // simulates that pre-effect window by mutating audio.src directly so the
    // React effects don't have a chance to reset retry state.
    vi.useFakeTimers();

    const { audio, container } = renderPlayer();
    const loadMock = vi.fn();
    audio.load = loadMock;
    audio.play = vi.fn().mockResolvedValue(undefined);

    // Mock audio.src so we can change what it reports without going through
    // React. Starting value matches the prop we rendered with.
    let currentSrc = audio.src || "https://example.com/audio.mp3";
    Object.defineProperty(audio, "src", {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        currentSrc = value;
      },
    });

    const playButton = container.querySelector(
      'button[aria-label="Play"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    setAudioError(audio, 2);
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // Simulate React committing a new src before the src-change useEffect
    // gets to run. The retry timer is still pending at this point.
    currentSrc = "https://example.com/other.mp3";

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    // The pending timer should have bailed because audio.src changed.
    expect(loadMock).not.toHaveBeenCalled();
  });

  it("does not apply stale retry state on canplay from a different src", async () => {
    // Regression: if canplay fires for a newly-selected recording while the
    // RESET for the previous one hasn't dispatched yet, handleCanPlayAfterError
    // used to apply the old savedPosition/wasPlaying to the new element.
    vi.useFakeTimers();

    const { audio, container } = renderPlayer();
    audio.load = vi.fn();
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;

    let currentSrc = audio.src || "https://example.com/audio.mp3";
    Object.defineProperty(audio, "src", {
      configurable: true,
      get: () => currentSrc,
      set: (value: string) => {
        currentSrc = value;
      },
    });

    const playButton = container.querySelector(
      'button[aria-label="Play"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    const initialPlayCalls = playMock.mock.calls.length;

    // Error at position 42 with was-playing=true captures that state.
    const setPaused = mockPaused(audio, false);
    setAudioError(audio, 2);
    audio.currentTime = 42;
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // Navigate (React commits new src; reset effect hasn't run yet).
    currentSrc = "https://example.com/other.mp3";
    audio.currentTime = 0;
    setPaused(true);
    // Loading the new source cleared the error, so only the src guard stands
    // between this canplay and the old recording's resume state.
    clearAudioError(audio);

    await act(async () => {
      audio.dispatchEvent(new Event("canplay"));
    });

    // Without the src guard, currentTime would have been forced to 42 and
    // play() called on the new recording.
    expect(audio.currentTime).toBe(0);
    expect(playMock.mock.calls.length).toBe(initialPlayCalls);
  });

  it("advances retry chain when load() errors synchronously during the retry callback", async () => {
    // Regression: handleError reads retryStateRef, which used to be synced
    // via a useEffect that runs after commit. When TIMER_FIRED's dispatch
    // was followed by an immediately-failing audio.load(), the error
    // handler saw phase="scheduled" (stale) and deduped the failure as
    // ERROR_DETECTED instead of advancing via RELOAD_FAILED. The chain
    // stalled after attempt 1.
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const { audio, container } = renderPlayer();

    // Mock audio.load() to SYNCHRONOUSLY fire an error event. This is the
    // "immediate offline / code-4 failure" case.
    audio.load = vi.fn(() => {
      setAudioError(audio, 4);
      audio.dispatchEvent(new Event("error"));
    });
    audio.play = vi.fn().mockResolvedValue(undefined);

    const playButton = container.querySelector(
      'button[aria-label="Play"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    setAudioError(audio, 2);
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    const timersAfterFirstError = setTimeoutSpy.mock.calls.length;

    // Fire the retry timer — callback dispatches TIMER_FIRED then calls
    // audio.load(), which synchronously dispatches error code 4.
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    // If retryStateRef lagged, handleError would have seen phase=scheduled
    // and deduped, leaving no new timer. With synchronous sync, handleError
    // sees phase=reloading and dispatches RELOAD_FAILED → attempt 2 scheduled.
    expect(setTimeoutSpy.mock.calls.length).toBeGreaterThan(timersAfterFirstError);
  });

  it("advances retry chain when the retry's reload fails before metadata loads", async () => {
    // Regression: an initial network error (code 2) would enter retry; the
    // retry's audio.load() failing with code 4 before any metadata loaded
    // used to fall through the retriability guard and strand the player in
    // "reloading" with isReconnecting stuck true. Now the reloading phase
    // always advances the chain regardless of error code.
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const { audio, container } = renderPlayer();
    const loadMock = vi.fn();
    audio.load = loadMock;
    audio.play = vi.fn().mockResolvedValue(undefined);

    const playButton = container.querySelector(
      'button[aria-label="Play"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      playButton?.click();
    });

    // Initial network error triggers retry chain.
    setAudioError(audio, 2);
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    const timersAfterFirstError = setTimeoutSpy.mock.calls.length;
    expect(timersAfterFirstError).toBeGreaterThan(0);

    // Advance through first retry delay → audio.load() called, phase = reloading.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(loadMock).toHaveBeenCalledTimes(1);

    // The retry's load() fails with code 4 before metadata ever loaded
    // (metadataLoadedRef still false). The retry chain must still advance.
    setAudioError(audio, 4);
    act(() => {
      audio.dispatchEvent(new Event("error"));
    });

    // A new retry timer must be scheduled for attempt #2 — previously the
    // player got stuck with no further progress.
    expect(setTimeoutSpy.mock.calls.length).toBeGreaterThan(timersAfterFirstError);
  });

  it("reconnects from the same place when Play is pressed after the retries gave up", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer();
    const load = vi.fn();
    audio.load = load;
    audio.play = vi.fn().mockResolvedValue(undefined);
    const pressPlay = () =>
      act(async () => {
        (container.querySelector('button[aria-label="Play"]') as HTMLButtonElement).click();
      });
    const fail = (code: number) => {
      setAudioError(audio, code);
      act(() => {
        audio.dispatchEvent(new Event("error"));
      });
    };

    await pressPlay();
    audio.currentTime = 42;
    fail(2);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      fail(4);
    }
    expect(load).toHaveBeenCalledTimes(10);
    act(() => {
      vi.advanceTimersByTime(300_000);
    });
    expect(load).toHaveBeenCalledTimes(10);

    // The last failed reload emptied the element.
    audio.currentTime = 0;
    await pressPlay();
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(load).toHaveBeenCalledTimes(11);

    clearAudioError(audio);
    vi.mocked(audio.play).mockClear();
    act(() => {
      audio.dispatchEvent(new Event("canplay"));
    });
    expect(audio.currentTime).toBe(42);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });
});

/** Count assignments to currentTime, the only thing that starts a seek. */
function countSeeks(audio: HTMLAudioElement) {
  let position = 0;
  const seeks: number[] = [];
  Object.defineProperty(audio, "currentTime", {
    configurable: true,
    get: () => position,
    set: (value: number) => {
      position = value;
      seeks.push(value);
    },
  });
  return seeks;
}

async function loadMetadata(audio: HTMLAudioElement, duration = 100) {
  mockReadyState(audio, 1);
  Object.defineProperty(audio, "duration", { value: duration, configurable: true });
  await act(async () => {
    audio.dispatchEvent(new Event("loadedmetadata"));
  });
}

describe("AudioPlayer progress slider", () => {
  const pointerCapture = {
    setPointerCapture: HTMLElement.prototype.setPointerCapture,
    hasPointerCapture: HTMLElement.prototype.hasPointerCapture,
    releasePointerCapture: HTMLElement.prototype.releasePointerCapture,
  };

  beforeEach(() => {
    // jsdom has no pointer capture; Radix's slider needs it to track a drag.
    const captured = new Set<number>();
    HTMLElement.prototype.setPointerCapture = (id: number) => void captured.add(id);
    HTMLElement.prototype.hasPointerCapture = (id: number) => captured.has(id);
    HTMLElement.prototype.releasePointerCapture = (id: number) => void captured.delete(id);
  });

  afterEach(() => {
    for (const [name, original] of Object.entries(pointerCapture)) {
      if (original) {
        Object.assign(HTMLElement.prototype, { [name]: original });
      } else {
        delete HTMLElement.prototype[name as keyof typeof pointerCapture];
      }
    }
  });

  function progressSlider(container: HTMLElement) {
    const slider = container.querySelector('[data-slot="slider"]') as HTMLElement;
    // 100 px wide for a 100 s recording: clientX is the target second.
    slider.getBoundingClientRect = () =>
      ({ left: 0, right: 100, width: 100, top: 0, bottom: 10, height: 10, x: 0, y: 0 }) as DOMRect;
    return slider;
  }

  it("seeks once when a drag ends, not on every move", async () => {
    const onSeek = vi.fn();
    const { audio, container } = renderPlayer({ onSeek });
    const seeks = countSeeks(audio);
    await loadMetadata(audio);
    const slider = progressSlider(container);

    await act(async () => {
      fireEvent.pointerDown(slider, { pointerId: 1, clientX: 10, button: 0 });
    });
    for (const clientX of [30, 50, 70]) {
      await act(async () => {
        fireEvent.pointerMove(slider, { pointerId: 1, clientX });
      });
    }
    // Dragging only previews the position.
    expect(seeks).toEqual([]);
    expect(container.textContent).toContain("1:10");

    await act(async () => {
      fireEvent.pointerUp(slider, { pointerId: 1, clientX: 70 });
      // Browsers report the lost capture after every drag.
      fireEvent.lostPointerCapture(slider, { pointerId: 1 });
    });

    expect(seeks).toEqual([70]);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(70);
  });

  it("does not seek when the browser cancels a drag", async () => {
    const { audio, container } = renderPlayer();
    const seeks = countSeeks(audio);
    await loadMetadata(audio);
    const slider = progressSlider(container);
    const play = async (time: number) => {
      audio.currentTime = time;
      await act(async () => {
        audio.dispatchEvent(new Event("timeupdate"));
      });
    };
    await play(10);
    seeks.length = 0;

    await act(async () => {
      fireEvent.pointerDown(slider, { pointerId: 1, clientX: 30, button: 0 });
    });
    await act(async () => {
      fireEvent.pointerMove(slider, { pointerId: 1, clientX: 70 });
    });
    await play(12);
    seeks.length = 0;
    await act(async () => {
      fireEvent.pointerCancel(slider, { pointerId: 1 });
    });
    await act(async () => {
      fireEvent.lostPointerCapture(slider, { pointerId: 1 });
    });

    expect(seeks).toEqual([]);
    expect(container.textContent).toContain("0:12");

    // The next key press or drag seeks again.
    const thumb = slider.querySelector('[role="slider"]') as HTMLElement;
    await act(async () => {
      fireEvent.keyDown(thumb, { key: "End" });
    });
    expect(seeks).toEqual([100]);
  });

  it("still seeks on every arrow key press", async () => {
    const { audio, container } = renderPlayer();
    const seeks = countSeeks(audio);
    await loadMetadata(audio);
    const thumb = container.querySelector(
      '[data-slot="slider"] [role="slider"]'
    ) as HTMLElement;

    await act(async () => {
      fireEvent.keyDown(thumb, { key: "End" });
    });
    await act(async () => {
      fireEvent.keyDown(thumb, { key: "ArrowLeft" });
    });

    expect(seeks).toEqual([100, 99.9]);

    // No preview lingers from the key press: the thumb follows playback.
    audio.currentTime = 20;
    await act(async () => {
      audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(thumb.getAttribute("aria-valuenow")).toBe("20");
    expect(container.textContent).toContain("0:20");
  });

  it("replaces a queued restore with a drag before the duration is known", async () => {
    const onSeek = vi.fn();
    const { audio, container } = renderPlayer({ seekTo: 30, seekKey: 1, onSeek });
    const seeks = countSeeks(audio);
    const slider = progressSlider(container);

    await act(async () => {
      fireEvent.pointerDown(slider, { pointerId: 1, clientX: 10, button: 0 });
    });
    await act(async () => {
      fireEvent.pointerMove(slider, { pointerId: 1, clientX: 45 });
    });
    await act(async () => {
      fireEvent.pointerUp(slider, { pointerId: 1, clientX: 45 });
    });

    expect(seeks).toEqual([45]);
    expect(onSeek).toHaveBeenCalledWith(45);

    await loadMetadata(audio);
    expect(audio.currentTime).toBe(45);
    expect(onSeek).toHaveBeenCalledTimes(1);
  });
});

describe("AudioPlayer external seek", () => {
  it.each([1, undefined])("keeps a pending user seek when autoplay resets (key %s)", async (seekKey) => {
    const onTimeUpdate = vi.fn();
    const options = { seekTo: 30, seekKey, autoPlayOnSeek: true, onTimeUpdate };
    const { audio, container, rerender } = renderPlayer(options);
    audio.play = vi.fn().mockResolvedValue(undefined);

    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
    });
    expect(audio.currentTime).toBe(40);

    // Clearing the caller's autoplay flag must not repeat the seek. A new
    // callback must not turn that prop update into another request either.
    rerender(playerElement({ ...options, autoPlayOnSeek: false, onTimeUpdate: vi.fn() }));
    await loadMetadata(audio);
    expect(audio.currentTime).toBe(40);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  it("does not replay a completed external seek when autoplay resets", async () => {
    const options = { seekTo: 30, seekKey: 1, autoPlayOnSeek: true };
    const { audio, container, rerender } = renderPlayer(options);
    audio.play = vi.fn().mockResolvedValue(undefined);
    const seeks = countSeeks(audio);
    await loadMetadata(audio);
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-backward"]')!);
    });
    expect(seeks).toEqual([30, 20]);

    rerender(playerElement({ ...options, autoPlayOnSeek: false }));
    expect(seeks).toEqual([30, 20]);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  it.each([
    { testId: "audio-skip-forward", target: 10 },
    { testId: "audio-skip-backward", target: 0 },
  ])("keeps queued autoplay at $target when controls beat the metadata event", async ({ testId, target }) => {
    const { audio, container } = renderPlayer({ seekTo: 30, seekKey: 1, autoPlayOnSeek: true });
    audio.play = vi.fn().mockResolvedValue(undefined);
    // readyState changes before the browser dispatches loadedmetadata.
    mockReadyState(audio, 1);
    await act(async () => {
      fireEvent.click(container.querySelector(`[data-testid="${testId}"]`)!);
    });
    expect(audio.currentTime).toBe(target);
    expect(audio.play).toHaveBeenCalledTimes(1);

    await loadMetadata(audio);
    expect(audio.currentTime).toBe(target);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  it.each([0, 50])("supersedes a pending target with an immediate external seek to %s", async (target) => {
    const { audio, rerender } = renderPlayer({ seekTo: 30, seekKey: 1, autoPlayOnSeek: true });
    audio.play = vi.fn().mockResolvedValue(undefined);
    mockReadyState(audio, 1);
    // The newer request carries its own play intent, replacing the old one.
    rerender(playerElement({ seekTo: target, seekKey: 2, autoPlayOnSeek: false }));
    expect(audio.currentTime).toBe(target);
    await loadMetadata(audio);
    expect(audio.currentTime).toBe(target);
    expect(audio.play).not.toHaveBeenCalled();
  });

  it("allows repeated same-time requests with distinct keys", async () => {
    const { audio, rerender } = renderPlayer();
    await loadMetadata(audio);
    const seeks = countSeeks(audio);
    rerender(playerElement({ seekTo: 25, seekKey: 1 }));
    audio.currentTime = 40;
    rerender(playerElement({ seekTo: 25, seekKey: 2 }));
    expect(seeks).toEqual([25, 40, 25]);
  });

  it("accepts target changes and cleared requests without a key", async () => {
    const { audio, rerender } = renderPlayer();
    await loadMetadata(audio);
    const seeks = countSeeks(audio);
    rerender(playerElement({ seekTo: 25 }));
    rerender(playerElement({ seekTo: 0 }));
    rerender(playerElement());
    rerender(playerElement({ seekTo: 0 }));
    expect(seeks).toEqual([25, 0, 0]);
  });

  it("restores the latest user target across a same-recording transport switch", async () => {
    const hash = "a".repeat(64);
    const src = `/api/catalogs/cat/recordings/${hash}/audio`;
    const options = { src, recordingHash: hash, seekTo: 30, seekKey: 1, autoPlayOnSeek: true };
    const { audio, container, rerender } = renderPlayer(options);
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.pause = vi.fn();
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
    });
    audio.currentTime = 0; // Changing src resets the media element.
    rerender(playerElement({ ...options, src: `${src}?local=1`, autoPlayOnSeek: false }));
    await loadMetadata(audio);
    expect(audio.currentTime).toBe(40);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  it("restores the position reached while hidden across a transport switch", async () => {
    const hash = "a".repeat(64);
    const src = `/api/catalogs/cat/recordings/${hash}/audio`;
    const { audio, rerender } = renderPlayer({ src, recordingHash: hash });
    audio.pause = vi.fn();
    await loadMetadata(audio);

    // A download finishing with the screen off swaps in the local package.
    setVisibilityState("hidden");
    audio.currentTime = 50;
    await act(async () => {
      audio.dispatchEvent(new Event("timeupdate"));
    });
    mockReadyState(audio, 0);
    audio.currentTime = 0;
    rerender(playerElement({ src: `${src}?local=1`, recordingHash: hash }));
    await loadMetadata(audio);

    expect(audio.currentTime).toBe(50);
  });

  it("keeps playing across a transport switch whose reset arrives before the player handles it", async () => {
    const hash = "a".repeat(64);
    const src = `/api/catalogs/cat/recordings/${hash}/audio`;
    const { audio, getByTestId, rerender } = renderPlayer({ src, recordingHash: hash });
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.pause = vi.fn();
    await loadMetadata(audio);
    audio.currentTime = 50;
    await act(async () => {
      audio.dispatchEvent(new Event("timeupdate"));
      fireEvent.click(getByTestId("audio-play-button"));
    });

    const setAttribute = audio.setAttribute.bind(audio);
    audio.setAttribute = (name, value) => {
      setAttribute(name, value);
      if (name !== "src") return;
      mockReadyState(audio, 0);
      audio.currentTime = 0;
      audio.dispatchEvent(new Event("emptied"));
      audio.dispatchEvent(new Event("timeupdate"));
    };
    await act(async () => {
      rerender(playerElement({ src: `${src}?local=1`, recordingHash: hash }));
    });
    await loadMetadata(audio);

    expect(audio.currentTime).toBe(50);
    expect(audio.play).toHaveBeenCalledTimes(2);
  });

  it("restores the current position instead of replaying a consumed request on source switch", async () => {
    const hash = "a".repeat(64);
    const src = `/api/catalogs/cat/recordings/${hash}/audio`;
    const options = { src, recordingHash: hash, seekTo: 30, seekKey: 1 };
    const { audio, container, rerender } = renderPlayer(options);
    audio.pause = vi.fn();
    await loadMetadata(audio);
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-backward"]')!);
    });
    expect(audio.currentTime).toBe(20);

    mockReadyState(audio, 0);
    audio.currentTime = 0;
    rerender(playerElement({ ...options, src: `${src}?local=1` }));
    await loadMetadata(audio);
    expect(audio.currentTime).toBe(20);
  });

  it("accepts a new recording's request after resetting the previous source", async () => {
    const first = "a".repeat(64);
    const second = "b".repeat(64);
    const { audio, rerender } = renderPlayer({
      src: `/api/catalogs/cat/recordings/${first}/audio`, seekTo: 30, seekKey: 1,
    });
    // Equal time and key are independent requests for different recordings.
    rerender(playerElement({
      src: `/api/catalogs/cat/recordings/${second}/audio`, seekTo: 30, seekKey: 1,
    }));
    await loadMetadata(audio);
    expect(audio.currentTime).toBe(30);
  });

  it.each([
    // Relative to the queued 30 s, not to the 0 the element reports without
    // metadata; ArrowRight is not clamped while the duration is still 0.
    { control: "skip forward", testId: "audio-skip-forward", code: undefined, target: 40 },
    { control: "skip backward", testId: "audio-skip-backward", code: undefined, target: 20 },
    { control: "ArrowLeft", testId: undefined, code: "ArrowLeft", target: 25 },
    { control: "ArrowRight", testId: undefined, code: "ArrowRight", target: 35 },
  ])("keeps a $control seek when queued restore metadata arrives", async ({ testId, code, target }) => {
    const onSeek = vi.fn();
    const onTimeUpdate = vi.fn();
    const { audio, container } = renderPlayer({ seekTo: 30, seekKey: 1, onSeek, onTimeUpdate });

    await act(async () => {
      if (testId) {
        fireEvent.click(container.querySelector(`[data-testid="${testId}"]`)!);
      } else {
        fireEvent.keyDown(document.body, { code });
      }
    });
    expect(audio.currentTime).toBe(target);
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(target);

    await loadMetadata(audio);
    expect(audio.currentTime).toBe(target);
    expect(onTimeUpdate).toHaveBeenCalledWith(target);
    expect(onSeek).toHaveBeenCalledTimes(1);
  });

  it("preserves queued auto-play after the user changes the target", async () => {
    const { audio, container } = renderPlayer({ seekTo: 30, seekKey: 1, autoPlayOnSeek: true });
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;

    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
    });
    expect(playMock).not.toHaveBeenCalled();

    await loadMetadata(audio);
    expect(audio.currentTime).toBe(40);
    expect(playMock).toHaveBeenCalledTimes(1);
  });

  it("clears a queued restore when the user seeks after metadata is available", async () => {
    const { audio, container } = renderPlayer({ seekTo: 30, seekKey: 1 });
    mockReadyState(audio, 1);

    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
    });
    expect(audio.currentTime).toBe(10);

    await loadMetadata(audio);
    expect(audio.currentTime).toBe(10);
  });

  it("applies seek immediately when metadata is already loaded", async () => {
    const onTimeUpdate = vi.fn();
    const { audio, rerender } = renderPlayer({
      onTimeUpdate,
    });

    // Simulate metadata already loaded (readyState >= 1)
    mockReadyState(audio, 1);
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });

    // Dispatch loadedmetadata to sync component state
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    // Now re-render with seekTo - since metadata is loaded, it should apply immediately
    rerender(
      <NextIntlClientProvider locale="en" messages={messages}>
        <AudioPlayer
          src="https://example.com/audio.mp3"
          seekTo={25}
          seekKey={1}
          onTimeUpdate={onTimeUpdate}
        />
      </NextIntlClientProvider>
    );

    // The seek should happen immediately because readyState >= 1
    expect(audio.currentTime).toBe(25);
    expect(onTimeUpdate).toHaveBeenCalledWith(25);
  });

  it("queues seek when metadata not loaded and applies on loadedmetadata", async () => {
    const onTimeUpdate = vi.fn();
    const { audio } = renderPlayer({
      seekTo: 30,
      seekKey: 1,
      onTimeUpdate,
    });

    // Default readyState is 0 (HAVE_NOTHING) - metadata not loaded
    // Verify seek was NOT applied immediately
    expect(audio.currentTime).toBe(0);
    expect(onTimeUpdate).not.toHaveBeenCalled();

    // Now simulate metadata loading
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    mockReadyState(audio, 1);

    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    // After metadata loads, the queued seek should be applied
    expect(audio.currentTime).toBe(30);
    expect(onTimeUpdate).toHaveBeenCalledWith(30);
  });

  it("auto-plays after queued seek when autoPlayOnSeek is true", async () => {
    const onTimeUpdate = vi.fn();
    const { audio } = renderPlayer({
      seekTo: 15,
      seekKey: 1,
      autoPlayOnSeek: true,
      onTimeUpdate,
    });

    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;

    // Verify seek not applied yet (no metadata)
    expect(audio.currentTime).toBe(0);
    expect(playMock).not.toHaveBeenCalled();

    // Load metadata
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    mockReadyState(audio, 1);

    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    // Seek should be applied and play() should be called
    expect(audio.currentTime).toBe(15);
    expect(playMock).toHaveBeenCalledTimes(1);
  });

  it("does not auto-play after queued seek when autoPlayOnSeek is false", async () => {
    const onTimeUpdate = vi.fn();
    const { audio } = renderPlayer({
      seekTo: 20,
      seekKey: 1,
      autoPlayOnSeek: false,
      onTimeUpdate,
    });

    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;

    // Load metadata
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    mockReadyState(audio, 1);

    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    // Seek should be applied but play() should NOT be called
    expect(audio.currentTime).toBe(20);
    expect(playMock).not.toHaveBeenCalled();
  });

  it("preserves queued seek when source switches for the same recording hash", async () => {
    const hash = "a".repeat(64);
    const catalogId = "20250101_120000";
    const srcA = `/api/catalogs/${catalogId}/recordings/${hash}/audio`;
    const srcB = `/api/catalogs/${catalogId}/recordings/${hash}/audio?source=listening&variant=clean`;

    const onTimeUpdate = vi.fn();
    const { audio, rerender } = renderPlayer({
      src: srcA,
      seekTo: 33,
      seekKey: 1,
      onTimeUpdate,
    });

    // Still no metadata, so seek is queued and not yet applied.
    expect(audio.currentTime).toBe(0);

    // Source switches before metadata arrives (e.g., async source preference load).
    rerender(
      <NextIntlClientProvider locale="en" messages={messages}>
        <AudioPlayer
          src={srcB}
          seekTo={33}
          seekKey={1}
          onTimeUpdate={onTimeUpdate}
        />
      </NextIntlClientProvider>
    );

    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    mockReadyState(audio, 1);

    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    expect(audio.currentTime).toBe(33);
    expect(onTimeUpdate).toHaveBeenCalledWith(33);
  });
});

describe("AudioPlayer lifecycle resume", () => {
  it("holds its time display while the page is hidden and catches up when shown", async () => {
    const onTimeUpdate = vi.fn();
    const { audio, container } = renderPlayer({ onTimeUpdate });
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    setVisibilityState("hidden");
    audio.currentTime = 20;
    await act(async () => {
      audio.dispatchEvent(new Event("timeupdate"));
    });

    // Position saving still hears about it; the screen does not change.
    expect(onTimeUpdate).toHaveBeenCalledWith(20);
    expect(container.textContent).not.toContain("0:20");

    await act(async () => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toContain("0:20");
  });

  it("restores the saved position when a visible page resumes with the audio reset to zero", async () => {
    const hash = "a".repeat(64);
    const onTimeUpdate = vi.fn();
    const { audio } = renderPlayer({
      src: `/api/catalogs/20250101_120000/recordings/${hash}/audio`,
      onTimeUpdate,
    });

    await act(async () => {});

    localStorage.setItem(`besedy-playback-position:u1:${hash}`, "47");
    mockReadyState(audio, 1);
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    mockPaused(audio, true);
    audio.currentTime = 0;

    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    await act(async () => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pageshow"));
    });

    expect(audio.currentTime).toBe(47);
    expect(onTimeUpdate).toHaveBeenCalledWith(47);
  });

  it.each(["81", null])("returns to an unplayed linked passage when the audio was discarded, saved position %s", async (saved) => {
    const hash = "c".repeat(64);
    const { audio } = renderPlayer({
      src: `/api/catalogs/20250101_120000/recordings/${hash}/audio`,
      seekTo: 10,
    });
    if (saved) localStorage.setItem(`besedy-playback-position:u1:${hash}`, saved);
    mockReadyState(audio, 1);
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    mockPaused(audio, true);
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(audio.currentTime).toBe(10);

    setVisibilityState("hidden");
    audio.currentTime = 0;
    await act(async () => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(audio.currentTime).toBe(10);
  });

  describe("when iOS restarts Safari's media process and WebKit reloads the audio", () => {
    const hash = "d".repeat(64);
    const src = `/api/catalogs/20250101_120000/recordings/${hash}/audio?format=aac`;

    /** Listen up to `position` and pause there. */
    async function listenTo(audio: HTMLAudioElement, position: number) {
      mockReadyState(audio, 4);
      mockPaused(audio, true);
      Object.defineProperty(audio, "duration", { value: 100, configurable: true });
      audio.currentTime = position;
      await act(async () => {
        audio.dispatchEvent(new Event("loadedmetadata"));
        audio.dispatchEvent(new Event("timeupdate"));
      });
    }

    // The events Safari on iOS 27.3 sent when its media process was ended. The
    // page stays loaded and visible throughout, so no pageshow or
    // visibilitychange follows.
    async function emptyAudio(audio: HTMLAudioElement) {
      mockReadyState(audio, 0);
      audio.currentTime = 0;
      await act(async () => {
        for (const type of ["abort", "emptied", "timeupdate", "loadstart"]) {
          audio.dispatchEvent(new Event(type));
        }
      });
    }

    async function reloadAudio(audio: HTMLAudioElement) {
      mockReadyState(audio, 1);
      await act(async () => {
        audio.dispatchEvent(new Event("durationchange"));
        audio.dispatchEvent(new Event("loadedmetadata"));
      });
    }

    it("returns to where the listener was, without playing", async () => {
      const onTimeUpdate = vi.fn();
      const { audio, container } = renderPlayer({ src, onTimeUpdate });
      const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
      await listenTo(audio, 47.5);

      await emptyAudio(audio);
      expect(container.textContent).toContain("0:47");

      await reloadAudio(audio);
      expect(audio.currentTime).toBe(47.5);
      expect(container.textContent).toContain("0:47");
      expect(onTimeUpdate).not.toHaveBeenCalledWith(0);
      expect(play).not.toHaveBeenCalled();
    });

    it("skips from where the listener was while the audio is still reloading", async () => {
      const { audio, getByTestId } = renderPlayer({ src });
      await listenTo(audio, 47.5);
      await emptyAudio(audio);

      await act(async () => {
        fireEvent.click(getByTestId("audio-skip-forward"));
      });
      await reloadAudio(audio);

      expect(audio.currentTime).toBe(57.5);
    });

    it("does not play again after a phone call paused it", async () => {
      const { audio, getByTestId } = renderPlayer({ src });
      const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
      await listenTo(audio, 47.5);
      await act(async () => {
        fireEvent.click(getByTestId("audio-play-button"));
        audio.dispatchEvent(new Event("play"));
        audio.dispatchEvent(new Event("pause"));
      });

      await emptyAudio(audio);
      await reloadAudio(audio);

      expect(audio.currentTime).toBe(47.5);
      expect(play).toHaveBeenCalledTimes(1);
    });

    it("leaves a reconnect to restore its own position", async () => {
      vi.useFakeTimers();
      try {
        const { audio, getByTestId } = renderPlayer({ src });
        vi.spyOn(audio, "play").mockResolvedValue(undefined);
        await listenTo(audio, 47.5);
        await act(async () => {
          fireEvent.click(getByTestId("audio-play-button"));
          setAudioError(audio, 2);
          audio.dispatchEvent(new Event("error"));
        });
        await act(async () => {
          vi.advanceTimersByTime(1000);
        });
        clearAudioError(audio);

        await emptyAudio(audio);
        await reloadAudio(audio);
        expect(audio.currentTime).toBe(0);

        await act(async () => {
          audio.dispatchEvent(new Event("canplay"));
        });
        expect(audio.currentTime).toBe(47.5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the position when the source changes during a reconnect", async () => {
      vi.useFakeTimers();
      try {
        const { audio, getByTestId, rerender } = renderPlayer({ src });
        vi.spyOn(audio, "play").mockResolvedValue(undefined);
        await listenTo(audio, 47.5);
        await act(async () => {
          fireEvent.click(getByTestId("audio-play-button"));
          setAudioError(audio, 2);
          audio.dispatchEvent(new Event("error"));
        });
        await act(async () => {
          vi.advanceTimersByTime(1000);
        });
        clearAudioError(audio);
        await emptyAudio(audio);

        await act(async () => {
          rerender(playerElement({ src: `${src}&local=1` }));
        });
        await reloadAudio(audio);
        expect(audio.currentTime).toBe(47.5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps playing when the source changes after WebKit resumed by itself", async () => {
      const { audio, rerender } = renderPlayer({ src });
      const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
      await listenTo(audio, 47.5);
      await emptyAudio(audio);
      await act(async () => {
        audio.dispatchEvent(new Event("play"));
      });

      await act(async () => {
        rerender(playerElement({ src: `${src}&local=1` }));
      });
      await reloadAudio(audio);

      expect(audio.currentTime).toBe(47.5);
      expect(play).toHaveBeenCalledTimes(1);
    });

    it("keeps playing when the source changes while the reload itself reconnects", async () => {
      vi.useFakeTimers();
      try {
        const { audio, getByTestId, rerender } = renderPlayer({ src });
        const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
        await listenTo(audio, 47.5);
        await act(async () => {
          fireEvent.click(getByTestId("audio-play-button"));
        });
        await emptyAudio(audio);
        await act(async () => {
          audio.dispatchEvent(new Event("play"));
          setAudioError(audio, 2);
          audio.dispatchEvent(new Event("error"));
        });
        play.mockClear();

        await act(async () => {
          rerender(playerElement({ src: `${src}&local=1` }));
        });
        clearAudioError(audio);
        await reloadAudio(audio);
        expect(audio.currentTime).toBe(47.5);
        expect(play).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stays paused when something else pauses it before the metadata", async () => {
      const { audio, rerender } = renderPlayer({ src });
      const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
      await listenTo(audio, 47.5);
      await emptyAudio(audio);
      await act(async () => {
        audio.dispatchEvent(new Event("play"));
        audio.dispatchEvent(new Event("pause"));
      });
      await reloadAudio(audio);
      expect(audio.currentTime).toBe(47.5);
      expect(play).not.toHaveBeenCalled();

      await emptyAudio(audio);
      await act(async () => {
        rerender(playerElement({ src: `${src}&local=1` }));
      });
      await reloadAudio(audio);
      expect(audio.currentTime).toBe(47.5);
      expect(play).not.toHaveBeenCalled();
    });

    it("stays paused when the source changes right after the listener paused", async () => {
      const { audio, getByTestId, rerender } = renderPlayer({ src });
      const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
      vi.spyOn(audio, "pause").mockImplementation(() => {});
      await listenTo(audio, 47.5);
      await emptyAudio(audio);
      await act(async () => {
        audio.dispatchEvent(new Event("play"));
      });
      // The browser delivers the pause event only later.
      await act(async () => {
        fireEvent.click(getByTestId("audio-play-button"));
      });

      await act(async () => {
        rerender(playerElement({ src: `${src}&local=1` }));
      });
      await reloadAudio(audio);
      expect(play).not.toHaveBeenCalled();
    });

    it("keeps a passage that still waits for metadata", async () => {
      const { audio, rerender } = renderPlayer({ src });
      const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
      await listenTo(audio, 47.5);
      await emptyAudio(audio);
      await act(async () => {
        rerender(playerElement({ src, seekTo: 80, autoPlayOnSeek: true }));
      });

      await emptyAudio(audio);
      await reloadAudio(audio);

      expect(audio.currentTime).toBe(80);
      expect(play).toHaveBeenCalledTimes(1);
    });

    it("does not queue the start over a saved position", async () => {
      const { audio } = renderPlayer({ src });
      await listenTo(audio, 0);
      localStorage.setItem(`besedy-playback-position:u1:${hash}`, "47");

      await emptyAudio(audio);
      await act(async () => {
        window.dispatchEvent(new Event("pageshow"));
      });
      await reloadAudio(audio);

      expect(audio.currentTime).toBe(47);
    });

    it("leaves another recording at its start", async () => {
      const { audio, rerender } = renderPlayer({ src });
      await listenTo(audio, 47.5);

      // The browser empties the element before the player handles the new source.
      const setAttribute = audio.setAttribute.bind(audio);
      audio.setAttribute = (name, value) => {
        setAttribute(name, value);
        if (name !== "src") return;
        mockReadyState(audio, 0);
        audio.currentTime = 0;
        audio.dispatchEvent(new Event("emptied"));
        audio.dispatchEvent(new Event("timeupdate"));
      };
      await act(async () => {
        rerender(playerElement({ src: src.replace(hash, "e".repeat(64)) }));
      });
      await reloadAudio(audio);

      expect(audio.currentTime).toBe(0);
    });
  });

  it("does not re-seek on resume when the audio element already kept its exact position", async () => {
    const hash = "b".repeat(64);
    const onTimeUpdate = vi.fn();
    const { audio } = renderPlayer({
      src: `/api/catalogs/20250101_120000/recordings/${hash}/audio`,
      onTimeUpdate,
    });

    await act(async () => {});

    localStorage.setItem(`besedy-playback-position:u1:${hash}`, "47");
    mockReadyState(audio, 1);
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    mockPaused(audio, true);
    audio.currentTime = 47.6;

    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });

    await act(async () => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pageshow"));
    });

    expect(audio.currentTime).toBe(47.6);
    expect(onTimeUpdate).not.toHaveBeenCalled();
  });
});

describe("AudioPlayer lock-screen controls", () => {
  const handlers = new Map<MediaSessionAction, () => void>();

  beforeEach(() => {
    handlers.clear();
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: {
        metadata: null,
        playbackState: "none",
        setActionHandler: (action: MediaSessionAction, handler: (() => void) | null) => {
          if (handler) handlers.set(action, handler);
          else handlers.delete(action);
        },
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "mediaSession");
    vi.useRealTimers();
  });

  it("plays and pauses the player", async () => {
    const { audio } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;
    audio.pause = vi.fn();

    await act(async () => {
      handlers.get("play")?.();
    });
    expect(playMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      handlers.get("pause")?.();
    });
    expect(audio.pause).toHaveBeenCalledTimes(1);
  });

  it("ignores play and pause while reconnecting, like the on-screen button", async () => {
    vi.useFakeTimers();
    const { audio, container } = renderPlayer();
    const playMock = vi.fn().mockResolvedValue(undefined);
    audio.play = playMock;
    audio.pause = vi.fn();

    await act(async () => {
      (container.querySelector('button[aria-label="Play"]') as HTMLButtonElement).click();
    });
    mockPaused(audio, false);
    setAudioError(audio, 2);
    await act(async () => {
      audio.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector('button[aria-label="Reconnecting..."]')).not.toBeNull();

    await act(async () => {
      handlers.get("play")?.();
      handlers.get("pause")?.();
    });

    expect(playMock).toHaveBeenCalledTimes(1);
    expect(audio.pause).not.toHaveBeenCalled();
  });
});

describe("AudioPlayer unmount", () => {
  it("releases the audio source when the player unmounts", async () => {
    const { audio, unmount } = renderPlayer();
    const loadSpy = vi.spyOn(audio, "load");

    await act(async () => {});
    expect(audio.getAttribute("src")).toBe("https://example.com/audio.mp3");

    unmount();

    expect(audio.hasAttribute("src")).toBe(false);
    expect(loadSpy).toHaveBeenCalled();
  });

  it("keeps the audio source through Strict Mode's simulated unmount", async () => {
    const { audio, unmount } = renderPlayer({ strictMode: true });

    await act(async () => {});
    expect(audio.getAttribute("src")).toBe("https://example.com/audio.mp3");

    // The real unmount still releases it.
    unmount();
    expect(audio.hasAttribute("src")).toBe(false);
  });
});

describe("AudioPlayer sleep timer", () => {
  type Timer = NonNullable<ReturnType<typeof useSleepTimer>>;

  function SleepTimerProbe({ timerRef }: { timerRef: { current: Timer | null } }) {
    const timer = useSleepTimer();
    useEffect(() => { timerRef.current = timer; }, [timer, timerRef]);
    return null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function renderWithSleepTimer() {
    const timerRef: { current: Timer | null } = { current: null };
    const utils = render(
      <NextIntlClientProvider
        locale="en"
        messages={{
          ...messages,
          sleepTimer: {
            label: "Sleep timer",
            activeLabel: "Sleep timer: {time} left",
            off: "Off",
            minutes: "{count} min",
          },
        }}
      >
        <SleepTimerProvider>
          <SleepTimerProbe timerRef={timerRef} />
          <AudioPlayer src="https://example.com/audio.mp3" />
        </SleepTimerProvider>
      </NextIntlClientProvider>,
    );
    const audio = utils.container.querySelector("audio")!;
    const setPaused = mockPaused(audio, true);
    audio.play = vi.fn(() => {
      setPaused(false);
      audio.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    audio.pause = vi.fn(() => {
      setPaused(true);
      audio.dispatchEvent(new Event("pause"));
    });
    return { ...utils, audio, timer: () => timerRef.current! };
  }

  it("shows the time left and fades the recording out when it runs out", async () => {
    const { audio, container, timer } = renderWithSleepTimer();
    act(() => timer().start(15));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="audio-play-button"]')!
        .click();
    });

    // Buffering before the audio is heard does not count.
    act(() => vi.advanceTimersByTime(60_000));
    expect(timer().remainingMs).toBe(15 * 60_000);
    act(() => {
      audio.dispatchEvent(new Event("playing"));
    });

    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(
      container.querySelector('[data-testid="sleep-timer-remaining"]')?.textContent,
    ).toBe("10:00");

    act(() => vi.advanceTimersByTime(10 * 60_000 + 2_500));
    expect(audio.pause).not.toHaveBeenCalled();
    expect(audio.volume).toBeCloseTo(0.5, 1);

    act(() => vi.advanceTimersByTime(2_500));
    expect(audio.pause).toHaveBeenCalledTimes(1);
    expect(audio.volume).toBe(1);
    expect(timer().remainingMs).toBeNull();
    expect(
      container.querySelector('[data-testid="sleep-timer-remaining"]'),
    ).toBeNull();
  });

  it("ends the fade without pausing when the listener changes the volume", async () => {
    const { audio, container, timer } = renderWithSleepTimer();
    act(() => timer().start(15));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="audio-play-button"]')!
        .click();
    });
    act(() => {
      audio.dispatchEvent(new Event("playing"));
    });

    act(() => vi.advanceTimersByTime(15 * 60_000 + 2_000));
    act(() => {
      fireEvent.keyDown(document.body, { code: "ArrowDown" });
    });
    act(() => vi.advanceTimersByTime(10_000));

    expect(audio.pause).not.toHaveBeenCalled();
    expect(audio.volume).toBeCloseTo(0.9);
  });
});

describe("AudioPlayer progress bar before the audio has loaded", () => {
  const bar = (container: HTMLElement) => {
    const thumb = container.querySelector('[data-slot="slider"] [role="slider"]')!;
    return [thumb.getAttribute("aria-valuenow"), thumb.getAttribute("aria-valuemax")];
  };

  it("shows a restored position in the length the page knows, then the audio's own length", async () => {
    const onTimeUpdate = vi.fn();
    const options = { knownDuration: 600, onTimeUpdate };
    const { audio, container, rerender } = renderPlayer(options);
    await act(async () => {});
    await act(async () => rerender(playerElement({ ...options, seekTo: 150, seekKey: 1 })));
    expect(bar(container)).toEqual(["150", "600"]);
    expect(container.textContent).toContain("2:30");
    expect(container.textContent).toContain("10:00");
    // Nothing has been listened to yet.
    expect(onTimeUpdate).not.toHaveBeenCalled();

    await loadMetadata(audio, 625);
    expect(audio.currentTime).toBe(150);
    expect(bar(container)).toEqual(["150", "625"]);
  });

  it("shows a position that is there from the first render", async () => {
    const { container } = renderPlayer({ knownDuration: 600, seekTo: 150, seekKey: 1 });
    await act(async () => {});
    expect(bar(container)).toEqual(["150", "600"]);
  });

  it("goes back to the start for another recording", async () => {
    const { container, rerender } = renderPlayer({ knownDuration: 600, seekTo: 150, seekKey: 1 });
    await act(async () => {});
    await act(async () =>
      rerender(playerElement({ src: "https://example.com/other.mp3", knownDuration: 300 }))
    );
    expect(bar(container)).toEqual(["0", "300"]);
  });

  it.each([
    { control: "the forward button", known: 600, target: 600 },
    { control: "the right arrow key", known: 600, target: 600 },
    { control: "the forward button", known: undefined, target: 607 },
    { control: "the right arrow key", known: undefined, target: 602 },
  ])("goes to $target with $control when the page knows $known", async ({ control, known, target }) => {
    const { audio, container } = renderPlayer({ knownDuration: known, seekTo: 597, seekKey: 1 });
    await act(async () => {});
    await act(async () => {
      if (control === "the forward button") {
        fireEvent.click(container.querySelector('[data-testid="audio-skip-forward"]')!);
      } else {
        fireEvent.keyDown(document.body, { code: "ArrowRight" });
      }
    });
    await loadMetadata(audio, 625);
    expect(audio.currentTime).toBe(target);
  });

  it("shows the position in the time label when the length is unknown", async () => {
    const { container } = renderPlayer({ seekTo: 150, seekKey: 1 });
    await act(async () => {});
    expect(bar(container)[0]).toBe("0");
    expect(container.textContent).toContain("2:30");
  });
});
