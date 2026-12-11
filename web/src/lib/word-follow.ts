/**
 * Following the word being spoken.
 *
 * The media element reports its time about four times a second. Words are
 * spoken faster than that, so a highlight that only moves on a report lights
 * a word up to a quarter second late and passes over short ones. The parts
 * that follow words therefore also wait, with one timer, for the moment the
 * word changes.
 */

interface TimedWord {
  start: number;
  end: number;
}

/** The soonest a follower looks again, so stalled audio is not polled every frame. */
export const WORD_FOLLOW_MIN_MS = 20;

/** Index of the word spoken at `time`, or -1 between words. */
export function wordIndexAt(words: readonly TimedWord[], time: number): number {
  return words.findIndex((word) => time >= word.start && time < word.end);
}

/**
 * Seconds of audio from `time` until the word to light changes: the end of
 * the word being spoken, else the start of the next one. Null after the last.
 */
export function secondsToWordChange(words: readonly TimedWord[], time: number): number | null {
  const current = wordIndexAt(words, time);
  if (current >= 0) return words[current].end - time;
  // Words are in spoken order, so the first that starts later is the next.
  const next = words.find((word) => word.start > time);
  return next ? next.start - time : null;
}

/**
 * How long to wait, in milliseconds, for `seconds` of audio played at `rate`.
 * A timer drops the fraction of a millisecond and would wake just before the
 * word changes, so the wait is rounded up.
 */
export function wordFollowDelay(seconds: number, rate = 1): number {
  return Math.max(WORD_FOLLOW_MIN_MS, Math.ceil((seconds / rate) * 1000 - 0.001));
}

/**
 * Whether a look made by the timer found the audio where it was when the
 * timer was set: the audio has stalled. The follower then waits for the next
 * time report instead of asking again and again. Audio that moved on but is
 * short of the awaited word has not stalled: its position moves in steps of
 * several milliseconds and trails a timer, most of all right after play.
 */
export function stalledSince(armedAt: number | null, time: number): boolean {
  return armedAt !== null && time <= armedAt + 0.001;
}
