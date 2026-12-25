import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { badgePlaces, CorrectionStrip, presenceMarkers, stripPlacement } from "@/components/correction/correction-strip";
import type { PresentPerson, StripSpan } from "@/components/correction/correction-types";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { name?: string }) => values?.name ?? key,
}));

function strip(
  ordinal: number,
  start: number,
  end: number,
  state: StripSpan["state"],
  kind: StripSpan["kind"] = "SEGMENT"
): StripSpan {
  return {
    spanId: `span-${ordinal}`,
    kind,
    ordinal,
    startSeconds: start,
    endSeconds: end,
    state,
    wantsMe: false,
  };
}

function pieces(): HTMLButtonElement[] {
  return [...screen.getByTestId("correction-strip").querySelectorAll<HTMLButtonElement>("button[data-state]")];
}

/** The stacking class of a piece, as a number. */
function layer(piece: HTMLElement): number {
  return Number(/\bz-(\d+)\b/.exec(piece.className)?.[1]);
}

describe("stripPlacement", () => {
  it("places a segment along the recording by time", () => {
    expect(stripPlacement({ startSeconds: 50, endSeconds: 75 }, null, 100)).toMatchObject({
      left: "min(50%, calc(100% - 2px))",
      width: "25%",
    });
  });

  it("draws a short pause as part of the segment before it", () => {
    expect(stripPlacement({ startSeconds: 50, endSeconds: 75 }, 80, 100).width).toBe("30%");
  });

  it("leaves a long silence empty", () => {
    expect(stripPlacement({ startSeconds: 50, endSeconds: 75 }, 90, 100).width).toBe("25%");
  });

  // From ten seconds on the pause is a stretch without text, drawn as one.
  it("joins only a pause shorter than a stretch without text", () => {
    expect(stripPlacement({ startSeconds: 50, endSeconds: 75 }, 84.5, 100).width).toBe("34.5%");
    expect(stripPlacement({ startSeconds: 50, endSeconds: 75 }, 85, 100).width).toBe("25%");
  });

  it("never draws a segment narrower than two pixels", () => {
    expect(stripPlacement({ startSeconds: 0, endSeconds: 0.01 }, 0.01, 10000).minWidth).toBe(2);
  });
});

describe("CorrectionStrip", () => {
  // Scattered single approvals among unchecked segments: each has a piece of
  // its own, in its own colour, however short it is next to the recording.
  it("draws every segment in the colour of its own state", () => {
    const spans = Array.from({ length: 300 }, (_, i) =>
      strip(i, i * 20, i * 20 + 20, i % 10 === 0 ? "needs_second_approval" : "not_reviewed")
    );

    render(<CorrectionStrip spans={spans} selectedOrdinal={null} onJump={() => {}} />);

    expect(pieces().map((piece) => piece.dataset.state)).toEqual(spans.map((span) => span.state));
    expect(pieces().filter((piece) => piece.className.includes("bg-amber-500"))).toHaveLength(30);
    // 20 s of a 100 minute recording is a third of a percent of the bar.
    expect(pieces()[10].style.width).toBe(stripPlacement(spans[10], spans[11].startSeconds, 6000).width);
    expect(pieces()[10].style.minWidth).toBe("2px");
  });

  // Where pieces overlap at their minimum width, what still wants somebody
  // is on top, and unchecked is above finished.
  it("keeps a dispute and a single approval above their neighbours", () => {
    render(
      <CorrectionStrip
        spans={[
          strip(0, 0, 10, "done"),
          strip(1, 10, 20, "not_reviewed"),
          strip(2, 20, 30, "needs_second_approval"),
          strip(3, 30, 40, "needs_attention"),
        ]}
        selectedOrdinal={0}
        onJump={() => {}}
      />
    );

    const [done, unchecked, once, disputed] = pieces().map(layer);
    expect(done).toBeLessThan(unchecked);
    expect(unchecked).toBeLessThan(once);
    expect(once).toBeLessThan(disputed);
    // The position marker is above all of them.
    expect(layer(screen.getByTestId("correction-strip-marker"))).toBeGreaterThan(disputed);
  });

  it("jumps to the segment that was clicked", async () => {
    const spans = [strip(0, 0, 10, "done"), strip(1, 10, 20, "needs_second_approval")];
    const onJump = vi.fn();

    render(<CorrectionStrip spans={spans} selectedOrdinal={null} onJump={onJump} />);
    await userEvent.click(pieces()[1]);

    expect(onJump).toHaveBeenCalledWith(spans[1]);
  });

  it("does nothing on a click between segments", async () => {
    const onJump = vi.fn();
    render(
      <CorrectionStrip
        spans={[strip(0, 0, 10, "done"), strip(1, 90, 100, "done")]}
        selectedOrdinal={null}
        onJump={onJump}
      />
    );

    await userEvent.click(pieces()[0].parentElement!);

    expect(onJump).not.toHaveBeenCalled();
  });

  it("leaves stretches no segment covers empty", () => {
    render(
      <CorrectionStrip
        spans={[strip(0, 0, 10, "done"), strip(1, 90, 100, "done")]}
        selectedOrdinal={null}
        onJump={() => {}}
      />
    );

    expect(pieces().map((piece) => piece.style.width)).toEqual(["10%", "10%"]);
  });

  it("draws a gap nobody has looked at in its own colour, and a decided one by its state", async () => {
    const spans = [
      strip(0, 0, 10, "done"),
      strip(1, 10, 40, "not_reviewed", "GAP"),
      strip(2, 40, 50, "not_reviewed"),
      strip(3, 50, 80, "needs_second_approval", "GAP"),
      strip(4, 80, 100, "done", "GAP"),
    ];
    const onJump = vi.fn();
    render(<CorrectionStrip spans={spans} selectedOrdinal={3} onJump={onJump} />);
    const drawn = pieces();
    // The gap after the last segment makes the bar as long as the recording.
    expect(drawn.map((piece) => piece.style.width)).toEqual(["10%", "30%", "10%", "30%", "20%"]);
    expect(drawn.map((piece) => piece.dataset.kind)).toEqual(["SEGMENT", "GAP", "SEGMENT", "GAP", "GAP"]);
    expect(drawn[1].className).toContain("bg-violet-400");
    expect(drawn[3].className).toContain("bg-amber-500");
    expect(drawn[4].className).toContain("bg-emerald-600");
    expect(drawn[2].className).not.toContain("bg-violet-400");
    // Above unchecked and finished pieces, below a single approval.
    const gapLayer = Number(/\bz-\[(\d+)\]/.exec(drawn[1].className)?.[1]);
    expect(gapLayer).toBeGreaterThan(layer(drawn[2]));
    expect(gapLayer).toBeLessThan(layer(drawn[3]));
    expect(screen.getByTestId("correction-strip-no-text")).toHaveTextContent("no_text");
    // The cursor stands on the selected gap like on any piece.
    expect(screen.getByTestId("correction-strip-marker").style.left).toBe("50%");

    await userEvent.click(drawn[1]);
    expect(onJump).toHaveBeenCalledWith(spans[1]);
  });

  it("names no fifth type in a recording without gaps", () => {
    render(<CorrectionStrip spans={[strip(0, 0, 10, "done")]} selectedOrdinal={null} onJump={() => {}} />);
    expect(screen.queryByTestId("correction-strip-no-text")).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "label" }).className).not.toMatch(/rounded/);
  });

  it("draws nothing for a recording with no length", () => {
    render(<CorrectionStrip spans={[strip(0, 0, 0, "done")]} selectedOrdinal={null} onJump={() => {}} />);

    expect(screen.queryByTestId("correction-strip")).toBeNull();
  });
});

/** A person on the segment `ordinal` of a strip whose segments take ten seconds each. */
function person(name: string, ordinal: number, editing = false): PresentPerson {
  return { userId: name, name, spanId: `span-${ordinal}`, ordinal, startSeconds: ordinal * 10, editing };
}

describe("badgePlaces", () => {
  const places = (people: PresentPerson[]) => badgePlaces(presenceMarkers(people), 100);

  it("starts a badge at its segment and keeps it inside the right edge", () => {
    expect(places([person("jana", 5)])).toEqual(["clamp(0rem, max(50% + 0rem), 100% - 2.125rem)"]);
  });

  it("starts a badge after the ones before it when they reach its segment", () => {
    expect(places([person("jana", 0, true), person("petr", 0), person("eva", 5)])).toEqual([
      "clamp(0rem, max(0% + 0rem), 100% - 7.125rem)",
      "clamp(5rem, max(0% + 5rem, 50% + 0rem), 100% - 2.125rem)",
    ]);
  });
});

describe("a focused badge while the others move", () => {
  const spans = Array.from({ length: 10 }, (_, i) => strip(i, i * 10, i * 10 + 10, "not_reviewed"));
  const jana = person("jana", 3);

  it.each<[string, PresentPerson[], PresentPerson[]]>([
    ["somebody appears later", [jana], [jana, person("petr", 7)]],
    ["somebody appears earlier", [jana], [person("petr", 1), jana]],
    ["somebody appears in between", [jana, person("eva", 9)], [jana, person("petr", 7), person("eva", 9)]],
    ["somebody later leaves", [jana, person("petr", 7)], [jana]],
    ["somebody later moves before it", [jana, person("petr", 7)], [person("petr", 1), jana]],
    ["one leaves as another appears", [person("petr", 1), jana], [jana, person("eva", 9)]],
    ["its person starts editing", [jana], [person("jana", 3, true)]],
  ])("still opens its own segment when %s", async (_what, before, after) => {
    const onJump = vi.fn();
    const ui = (present: PresentPerson[]) => (
      <CorrectionStrip spans={spans} selectedOrdinal={0} present={present} onJump={onJump} />
    );
    const { rerender } = render(ui(before));
    const badge = () =>
      within(screen.getByTestId("correction-strip-presence")).getByRole("button", { name: /jana/ });
    const focused = badge();
    focused.focus();

    rerender(ui(after));

    expect(badge()).toBe(focused);
    expect(focused).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onJump.mock.calls).toEqual([[spans[3]]]);
  });

  it.each<[string, PresentPerson[], PresentPerson[]]>([
    ["leaves", [person("petr", 1), jana], [person("petr", 1)]],
    ["moves on", [jana], [person("jana", 5)]],
  ])("opens nothing when its person %s", async (_what, before, after) => {
    const onJump = vi.fn();
    const ui = (present: PresentPerson[]) => (
      <CorrectionStrip spans={spans} selectedOrdinal={0} present={present} onJump={onJump} />
    );
    const { rerender } = render(ui(before));
    within(screen.getByTestId("correction-strip-presence")).getByRole("button", { name: /jana/ }).focus();

    rerender(ui(after));

    await userEvent.keyboard("{Enter}");
    expect(onJump).not.toHaveBeenCalled();
  });
});
