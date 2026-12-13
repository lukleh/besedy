import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeGaps, GAP_SAMPLE_RATE, MIN_GAP_SECONDS } from "@/lib/correction/gaps";

// The same file tests/test_correction_segmentation.py checks the Python rule
// against, so a workspace's stored gaps and the nightly integrity check's
// expected ones cannot differ.
const contract = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../contracts/correction-gaps.json"), "utf-8")
) as {
  minGapSamples: number;
  cases: { name: string; spans: [number, number][]; totalSamples: number; expected: [number, number][] }[];
};

describe("correction gaps contract", () => {
  it("uses the contract's minimum", () => {
    expect(MIN_GAP_SECONDS * GAP_SAMPLE_RATE).toBe(contract.minGapSamples);
  });

  it.each(contract.cases.map((testCase) => [testCase.name, testCase] as const))("%s", (_name, testCase) => {
    const gaps = computeGaps(
      testCase.spans.map(([startSample, endSample]) => ({ startSample, endSample })),
      testCase.totalSamples
    );
    expect(gaps.map((gap) => [gap.startSample, gap.endSample])).toEqual(testCase.expected);
  });
});

const s = (seconds: number) => seconds * 16000;
const span = (start: number, end: number) => ({ startSample: s(start), endSample: s(end) });

describe("gaps between segments", () => {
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
