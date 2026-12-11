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
  const next = words.find((word) => word.start > time);
  return next ? next.start - time : null;
}

/** How long to wait, in milliseconds, for `seconds` of audio played at `rate`. */
export function wordFollowDelay(seconds: number, rate = 1): number {
  return Math.max(WORD_FOLLOW_MIN_MS, (seconds / rate) * 1000);
}

/**
 * Whether a look made by the timer found the audio short of the moment it
 * waited for: the audio has stalled. The follower then waits for the next
 * time report instead of asking again and again.
 */
export function stalledBefore(awaited: number | null, time: number): boolean {
  return awaited !== null && time < awaited - 0.005;
}
