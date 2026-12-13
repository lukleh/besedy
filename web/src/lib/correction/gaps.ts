/**
 * Stretches of a recording that no segment covers (ADR 0018).
 *
 * Segments are cut from the speech the VAD found, and a source can leave out
 * a whole stretch: a break, chatter, music, or speech it skipped. Each such
 * stretch is stored as a piece of the check when the workspace is started.
 * This is the rule that finds them; `contracts/correction-gaps.json` holds
 * it for the Python side too.
 */

export const GAP_SAMPLE_RATE = 16000;

/**
 * A pause shorter than this between two spans is part of speaking and is not
 * shown. The strip over the recording joins the same pauses.
 */
export const MIN_GAP_SECONDS = 10;

const MIN_GAP_SAMPLES = MIN_GAP_SECONDS * GAP_SAMPLE_RATE;

/**
 * How far the last segment may reach past the staged audio's end. The VAD
 * pads its last window, so a region at the end of a recording can end a
 * fraction of a second after the audio does; the training export allows the
 * same second. Such a check has no gap after its last segment.
 */
export const END_SLACK_SAMPLES = GAP_SAMPLE_RATE;

export interface GapBounds {
  startSample: number;
  endSample: number;
}

export interface SpanBounds {
  startSample: number;
  endSample: number;
}

/**
 * The stretches of at least MIN_GAP_SECONDS before the first span, between
 * spans and after the last one. `spans` are in source order. Without the
 * recording's length (`totalSamples` null) there is no stretch after the last
 * span.
 */
export function computeGaps(spans: readonly SpanBounds[], totalSamples: number | null): GapBounds[] {
  const gaps: GapBounds[] = [];
  let covered = 0;
  for (const span of spans) {
    if (span.startSample - covered >= MIN_GAP_SAMPLES) {
      gaps.push({ startSample: covered, endSample: span.startSample });
    }
    covered = Math.max(covered, span.endSample);
  }
  if (totalSamples !== null && totalSamples - covered >= MIN_GAP_SAMPLES) {
    gaps.push({ startSample: covered, endSample: totalSamples });
  }
  return gaps;
}

export function samplesToSeconds(samples: number): number {
  return samples / GAP_SAMPLE_RATE;
}
