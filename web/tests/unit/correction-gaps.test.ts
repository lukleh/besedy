import { describe, expect, it } from "vitest";
import { computeGaps, MIN_GAP_SECONDS } from "@/lib/correction/gaps";
import { gapEndingAt, gapProgress } from "@/components/correction/correction-gap";
import type { GapView } from "@/components/correction/correction-types";

const s = (seconds: number) => seconds * 16000;
const span = (start: number, end: number) => ({ startSample: s(start), endSample: s(end) });

describe("stretches between spans", () => {
  it("finds stretches before, between and after the spans", () => {
    expect(computeGaps([span(12, 20), span(20, 25), span(40, 45)], s(60))).toEqual([
      { startSample: 0, endSample: s(12) },
      { startSample: s(25), endSample: s(40) },
      { startSample: s(45), endSample: s(60) },
    ]);
  });

  it("leaves out pauses shorter than the threshold", () => {
    const short = MIN_GAP_SECONDS - 0.001;
    expect(computeGaps([span(0, 10), span(10 + short, 30)], s(30 + short))).toEqual([]);
    expect(computeGaps([span(0, 10), span(10 + MIN_GAP_SECONDS, 30)], s(30))).toEqual([
      { startSample: s(10), endSample: s(20) },
    ]);
  });

  it("has no stretch after the last span without the recording's length", () => {
    expect(computeGaps([span(0, 5)], null)).toEqual([]);
  });

  it("measures from the furthest end so far", () => {
    expect(computeGaps([span(0, 30), span(5, 10), span(35, 40)], s(40))).toEqual([]);
  });

  it("finds an empty recording to be one stretch", () => {
    expect(computeGaps([], s(15))).toEqual([{ startSample: 0, endSample: s(15) }]);
  });
});

function gap(start: number, end: number, kind: "NOTHING_TO_TRANSCRIBE" | "SPEECH_MISSING" | null = null): GapView {
  return {
    startSample: s(start),
    endSample: s(end),
    startSeconds: start,
    endSeconds: end,
    mark: kind ? { kind, actorKey: "user-1", name: "Jana", markedAt: "2026-12-13T10:00:00.000Z" } : null,
  };
}

describe("stretches in the list", () => {
  it("places a stretch before the segment it ends at", () => {
    const gaps = [gap(0, 12), gap(25, 40)];
    expect(gapEndingAt(gaps, 40)).toBe(gaps[1]);
    expect(gapEndingAt(gaps, 12)).toBe(gaps[0]);
    expect(gapEndingAt(gaps, 20)).toBeUndefined();
  });

  it("counts marked stretches and those missing speech", () => {
    expect(gapProgress([gap(0, 12, "NOTHING_TO_TRANSCRIBE"), gap(25, 40, "SPEECH_MISSING"), gap(45, 60)])).toEqual({
      total: 3,
      marked: 2,
      missing: 1,
    });
  });
});
