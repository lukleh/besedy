import { describe, expect, it } from "vitest";
import { regionIndexAt, spanAudioRegions } from "@/components/correction/correction-span-audio";
import { spanViewSchema, type SpanView } from "@/components/correction/correction-types";
import { listenRegionsInSeconds } from "@/lib/correction/playback-coverage";
import { regionIndexForMidpoint } from "@/lib/correction/segmentation";

function span(overrides: Partial<SpanView>): SpanView {
  return {
    id: "span-1",
    kind: "SEGMENT",
    ordinal: 0,
    startSeconds: 10,
    endSeconds: 27,
    originalText: "",
    text: "",
    revisionId: "rev-1",
    isEdited: false,
    state: "not_reviewed",
    approverIds: [],
    disapproverIds: [],
    commentCount: 0,
    lastEditedById: null,
    lastEditedAt: null,
    speechRegions: [
      [160000, 297600],
      [307200, 438400],
    ],
    flags: [],
    machineWords: [
      { word: "Dnes", start: 10.4, end: 10.9 },
      { word: "budeme", start: 10.9, end: 11.5 },
    ],
    ...overrides,
  };
}

describe("span audio regions", () => {
  it("counts the machine words in each speech region, so speech without text stands out", () => {
    expect(spanAudioRegions(span({}))).toEqual([
      { start: 10, end: 18.6, wordCount: 2 },
      { start: 19.2, end: 27.4, wordCount: 0 },
    ]);
  });

  it("counts a word whose midpoint falls in a gap in the nearest region, as the segmentation does", () => {
    const words = [
      { word: "Dnes", start: 10.4, end: 10.9 },
      // Midpoint 19.0: 0.4 s after the first region, 0.2 s before the second.
      { word: "mluvit", start: 18.8, end: 19.2 },
    ];
    expect(spanAudioRegions(span({ machineWords: words }))).toEqual([
      { start: 10, end: 18.6, wordCount: 1 },
      { start: 19.2, end: 27.4, wordCount: 1 },
    ]);
  });

  it("finds the region at a time, else the next one, else the last", () => {
    const regions = spanAudioRegions(span({}));
    expect(regionIndexAt(regions, 12)).toBe(0);
    expect(regionIndexAt(regions, 18.9)).toBe(1);
    expect(regionIndexAt(regions, 5)).toBe(0);
    expect(regionIndexAt(regions, 40)).toBe(1);
  });
});

describe("current correction span contract", () => {
  it.each(["speechRegions", "machineWords", "flags"])("rejects a response missing %s", (field) => {
    const response: Record<string, unknown> = span({});
    delete response[field];
    expect(spanViewSchema.safeParse(response).success).toBe(false);
  });

  it("requires recorded speech regions of a segment, and none of a gap", () => {
    expect(spanViewSchema.safeParse(span({ speechRegions: [] })).success).toBe(false);
    expect(spanViewSchema.safeParse({ ...span({}), speechRegions: null }).success).toBe(false);
    expect(spanViewSchema.safeParse(span({})).success).toBe(true);
    expect(spanViewSchema.safeParse(span({ kind: "GAP", speechRegions: [], machineWords: [] })).success).toBe(true);
    expect(spanViewSchema.safeParse(span({ kind: "GAP" })).success).toBe(false);
    const withoutKind: Record<string, unknown> = span({});
    delete withoutKind.kind;
    expect(spanViewSchema.safeParse(withoutKind).success).toBe(false);
  });

  it("measures listening against a segment's speech and the whole of a gap", () => {
    expect(listenRegionsInSeconds(span({}))).toEqual([[10, 18.6], [19.2, 27.4]]);
    expect(listenRegionsInSeconds(span({ kind: "GAP", speechRegions: [], machineWords: [] }))).toEqual([[10, 27]]);
  });
});

describe("regionIndexForMidpoint", () => {
  const regions: ReadonlyArray<readonly [number, number]> = [
    [0, 1],
    [2, 3],
    [5, 6],
  ];

  it("returns the region holding the midpoint", () => {
    expect(regionIndexForMidpoint(regions, 0)).toBe(0);
    expect(regionIndexForMidpoint(regions, 2.5)).toBe(1);
    expect(regionIndexForMidpoint(regions, 6)).toBe(2);
  });

  it("returns the nearest region for a midpoint in a gap or outside, the earlier on a tie", () => {
    expect(regionIndexForMidpoint(regions, 1.2)).toBe(0);
    expect(regionIndexForMidpoint(regions, 1.5)).toBe(0);
    expect(regionIndexForMidpoint(regions, 4.5)).toBe(2);
    expect(regionIndexForMidpoint(regions, -4)).toBe(0);
    expect(regionIndexForMidpoint(regions, 40)).toBe(2);
  });

  it("returns -1 without regions", () => {
    expect(regionIndexForMidpoint([], 1)).toBe(-1);
  });
});
