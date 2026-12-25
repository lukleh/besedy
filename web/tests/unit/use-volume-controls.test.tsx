import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useVolumeControls } from "@/components/player/use-volume-controls";

function setup(audio: HTMLAudioElement) {
  return renderHook(() =>
    useVolumeControls({ audioRef: { current: audio }, cancelSleepFade: vi.fn() })
  ).result;
}

it("silences an element whose volume a page cannot set, as on iOS", () => {
  const audio = document.createElement("audio");
  Object.defineProperty(audio, "volume", { get: () => 1, set: () => {} });
  const controls = setup(audio);

  act(() => controls.current.toggleMute());
  expect(audio.muted).toBe(true);
  act(() => controls.current.toggleMute());
  expect(audio.muted).toBe(false);
});

it("keeps muted in step with the slider and the keyboard", () => {
  const audio = document.createElement("audio");
  const controls = setup(audio);

  act(() => controls.current.setVolumeLevel(0));
  expect(audio.muted).toBe(true);
  act(() => controls.current.adjustVolume(0.1));
  expect(audio.muted).toBe(false);
  act(() => controls.current.adjustVolume(-0.1));
  expect(audio.muted).toBe(true);
  act(() => controls.current.setVolumeLevel(0.5));
  expect(audio.muted).toBe(false);
});
