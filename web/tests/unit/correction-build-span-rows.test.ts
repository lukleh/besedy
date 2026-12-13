import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ default: {} }));

import { buildSpanRows } from "@/lib/correction/workspace-service";
import { hashSpanText } from "@/lib/correction/text";
import type { Segmentation, SegmentedSpan } from "@/lib/correction/segmentation";

const s = (seconds: number) => seconds * 16000;

function segment(chunk: number, region: number, start: number, end: number, text: string): SegmentedSpan {
  return {
    chunk,
    firstRegion: region,
    lastRegion: region,
    startSample: s(start),
    endSample: s(end),
    regions: [{ start: s(start), end: s(end) }],
    wordIndices: [0],
    words: [{ word: text, start, end }],
    text,
  };
}

function segmentation(spans: SegmentedSpan[]): Segmentation {
  return { version: "chunks-v1", chunkCount: 1, spans };
}

// ADR 0018: a check is made of pieces, and a gap is one of them.
describe("buildSpanRows", () => {
  it("puts a gap wherever ten seconds or more lie outside the segments, in the order of the recording", () => {
    const rows = buildSpanRows(
      segmentation([segment(0, 0, 12, 20, "a"), segment(0, 1, 21, 25, "b"), segment(1, 2, 40, 45, "c")]),
      s(60)
    );

    expect(rows.map((row) => [row.kind, row.ordinal, row.startSample / 16000, row.endSample / 16000])).toEqual([
      ["GAP", 0, 0, 12],
      ["SEGMENT", 1, 12, 20],
      // One second between two segments is a pause in speaking, not a gap.
      ["SEGMENT", 2, 21, 25],
      ["GAP", 3, 25, 40],
      ["SEGMENT", 4, 40, 45],
      ["GAP", 5, 45, 60],
    ]);
  });

  it("stores a gap as a piece without machine text, speech regions, words or a chunk", () => {
    const [gap, piece] = buildSpanRows(segmentation([segment(3, 7, 10, 20, "text")]), s(20));

    expect(gap).toMatchObject({
      kind: "GAP",
      chunk: null,
      firstRegion: null,
      lastRegion: null,
      speechRegions: [],
      machineWords: [],
      text: "",
      textHash: hashSpanText(""),
    });
    expect(piece).toMatchObject({
      kind: "SEGMENT",
      chunk: 3,
      firstRegion: 7,
      lastRegion: 7,
      speechRegions: [[s(10), s(20)]],
      text: "text",
    });
    expect(new Set([gap.id, gap.revisionId, piece.id, piece.revisionId]).size).toBe(4);
  });

  it("accepts a last segment ending up to a second after the audio, and refuses more", () => {
    // The VAD pads its last window; such a check has no gap after it.
    const spans = [segment(0, 0, 0, 20, "a"), segment(0, 1, 80, 85, "b")];
    const rows = buildSpanRows(segmentation(spans), s(84));
    expect(rows.map((row) => [row.kind, row.startSample, row.endSample])).toEqual([
      ["SEGMENT", 0, s(20)],
      ["GAP", s(20), s(80)],
      ["SEGMENT", s(80), s(85)],
    ]);
    expect(() => buildSpanRows(segmentation(spans), s(84) - 1)).toThrow(/after the staged audio/);
    // Regions that are not this audio's: no eighty-second gap in a minute.
    expect(() => buildSpanRows(segmentation([segment(0, 0, 80, 85, "b")]), s(60))).toThrow(
      /after the staged audio/
    );
  });

  it("adds nothing to a recording without such stretches", () => {
    const rows = buildSpanRows(segmentation([segment(0, 0, 0, 20, "a"), segment(0, 1, 29, 40, "b")]), s(49));
    expect(rows.map((row) => row.kind)).toEqual(["SEGMENT", "SEGMENT"]);
    expect(rows.map((row) => row.ordinal)).toEqual([0, 1]);
  });
});
