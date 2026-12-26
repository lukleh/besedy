/** @vitest-environment jsdom */

import { useState } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Slider } from "@/components/ui/slider";

/** Previews a drag in state and seeks on release, as the player does. */
function Seekbar({ onSeek }: { onSeek: (value: number) => void }) {
  const [value, setValue] = useState(20);
  return (
    <Slider
      value={[value]}
      onValueChange={([next]) => setValue(next)}
      onValueCommit={([next]) => onSeek(next)}
      aria-label="Seek"
    />
  );
}

/** Pointer events as a busy browser delivers them: nothing renders in between. */
function drag(...events: [type: string, x: number][]) {
  const slider = screen.getByRole("slider");
  act(() => {
    for (const [type, clientX] of events) {
      slider.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX })
      );
    }
  });
}

const pointerCapture = ["setPointerCapture", "releasePointerCapture", "hasPointerCapture"] as const;

describe("Slider release", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    // jsdom has no layout and no pointer capture; the track is 100 px wide.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 10)
    );
    let captured = false;
    Object.assign(HTMLElement.prototype, {
      setPointerCapture: () => (captured = true),
      releasePointerCapture: () => (captured = false),
      hasPointerCapture: () => captured,
    });
  });

  afterEach(() => {
    cleanup();
    // jsdom has none of its own, so there is nothing to put back.
    for (const name of pointerCapture) delete (HTMLElement.prototype as Partial<HTMLElement>)[name];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("commits where the drag was released, not the last position shown", () => {
    const onSeek = vi.fn();
    render(<Seekbar onSeek={onSeek} />);
    drag(["pointerdown", 20]);
    drag(["pointermove", 50]);
    drag(["pointermove", 90], ["pointerup", 90]);
    expect(onSeek.mock.calls).toEqual([[90]]);
  });

  it("commits a drag released before any of it was shown", () => {
    const onSeek = vi.fn();
    render(<Seekbar onSeek={onSeek} />);
    drag(["pointerdown", 20]);
    drag(["pointermove", 90], ["pointerup", 90]);
    expect(onSeek.mock.calls).toEqual([[90]]);
  });

  it("commits nothing when the drag returns to where it started", () => {
    const onSeek = vi.fn();
    render(<Seekbar onSeek={onSeek} />);
    drag(["pointerdown", 20]);
    drag(["pointermove", 50]);
    drag(["pointermove", 20], ["pointerup", 20]);
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("commits nothing when the browser cancels before the move was shown", () => {
    const onSeek = vi.fn();
    render(<Seekbar onSeek={onSeek} />);
    drag(["pointerdown", 20]);
    drag(["pointermove", 90], ["pointercancel", 90], ["lostpointercapture", 90]);
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("does not make React warn when the slider keeps its own value", () => {
    const onChange = vi.fn();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Slider defaultValue={[20]} onValueChange={onChange} onValueCommit={vi.fn()} aria-label="Seek" />);
    drag(["pointerdown", 20]);
    drag(["pointermove", 90]);
    expect(onChange).toHaveBeenLastCalledWith([90]);
    expect(errors).not.toHaveBeenCalled();
  });
});
