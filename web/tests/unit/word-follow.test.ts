import { describe, expect, it } from "vitest";
import {
  WORD_FOLLOW_MIN_MS,
  secondsToWordChange,
  stalledBefore,
  wordFollowDelay,
  wordIndexAt,
} from "@/lib/word-follow";

const WORDS = [
  { start: 1, end: 1.2 },
  { start: 1.2, end: 1.3 },
  { start: 2, end: 2.5 },
];

describe("wordIndexAt", () => {
  it("finds the word holding the time, its start included and its end not", () => {
    expect(wordIndexAt(WORDS, 1)).toBe(0);
    expect(wordIndexAt(WORDS, 1.19)).toBe(0);
    expect(wordIndexAt(WORDS, 1.2)).toBe(1);
    expect(wordIndexAt(WORDS, 2.5)).toBe(-1);
  });

  it("finds no word in a pause, before the first word or after the last", () => {
    expect(wordIndexAt(WORDS, 0.5)).toBe(-1);
    expect(wordIndexAt(WORDS, 1.6)).toBe(-1);
    expect(wordIndexAt(WORDS, 3)).toBe(-1);
  });
});

describe("secondsToWordChange", () => {
  it("waits for the end of the word being spoken", () => {
    expect(secondsToWordChange(WORDS, 1.05)).toBeCloseTo(0.15);
    expect(secondsToWordChange(WORDS, 1.2)).toBeCloseTo(0.1);
  });

  it("waits for the next word in a pause and before the first word", () => {
    expect(secondsToWordChange(WORDS, 1.5)).toBeCloseTo(0.5);
    expect(secondsToWordChange(WORDS, 0)).toBeCloseTo(1);
  });

  it("has nothing to wait for after the last word", () => {
    expect(secondsToWordChange(WORDS, 2.5)).toBeNull();
    expect(secondsToWordChange([], 0)).toBeNull();
  });
});

describe("wordFollowDelay", () => {
  it("turns audio seconds into a wait at the playback rate", () => {
    expect(wordFollowDelay(0.3)).toBeCloseTo(300);
    expect(wordFollowDelay(0.3, 0.6)).toBeCloseTo(500);
  });

  it("never waits less than the minimum", () => {
    expect(wordFollowDelay(0.001)).toBe(WORD_FOLLOW_MIN_MS);
  });
});

describe("stalledBefore", () => {
  it("tells audio that fell short of the awaited moment from audio that reached it", () => {
    expect(stalledBefore(2, 1.9)).toBe(true);
    expect(stalledBefore(2, 1.999)).toBe(false);
    expect(stalledBefore(2, 2.1)).toBe(false);
    expect(stalledBefore(null, 0)).toBe(false);
  });
});
