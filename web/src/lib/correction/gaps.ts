/**
 * Stretches of a check that no span covers (ADR 0017).
 *
 * Spans are cut from the speech the VAD found, and a source can leave out a
 * whole stretch: a break, chatter, music, or speech it skipped. Such a stretch
 * has no span, so without this a person could neither hear it nor say what it
 * is. The stretches are computed from the frozen span bounds rather than
 * stored, so they are the same for the life of the workspace; a stretch is
 * named by the sample it starts at.
 *
 * Pure, so the client and the server compute the same thing.
 */

export const GAP_SAMPLE_RATE = 16000;

/**
 * A pause shorter than this between two spans is part of speaking and is not
 * shown. The strip over the recording joins the same pauses.
 */
export const MIN_GAP_SECONDS = 10;

const MIN_GAP_SAMPLES = MIN_GAP_SECONDS * GAP_SAMPLE_RATE;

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
