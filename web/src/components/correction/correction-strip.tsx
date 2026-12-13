"use client";

// A bar over the whole recording: every segment at its own place, coloured by
// what it still needs. It shows where the gaps and the disputes are, which a
// list of several hundred segments cannot, and a click on it jumps there.

import { useMemo, type CSSProperties, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { formatClock } from "@/lib/correction/format";
import { GAP_SAMPLE_RATE, MIN_GAP_SECONDS } from "@/lib/correction/gaps";
import type { GapView, PresentPerson, SpanState, StripSpan } from "./correction-types";
import { PersonChip } from "./person-chip";

const COLOURS: Record<SpanState, string> = {
  needs_attention: "bg-destructive",
  // Opaque, so that two unchecked segments sharing a pixel do not look darker.
  not_reviewed: "bg-[color-mix(in_oklab,var(--muted-foreground)_25%,var(--muted))]",
  needs_second_approval: "bg-amber-500",
  done: "bg-emerald-600",
};

/**
 * Which segment shows where two of them share a pixel. A segment is never
 * drawn narrower than MIN_WIDTH_PX, so on a long recording or a narrow screen
 * it reaches over the ones after it. A dispute or a single approval among
 * unchecked segments stays visible, and so does an unchecked segment among
 * finished ones: a stretch only looks finished when everything in it is.
 */
const LAYER: Record<SpanState, string> = {
  needs_attention: "z-30",
  needs_second_approval: "z-20",
  not_reviewed: "z-10",
  done: "z-0",
};

/**
 * A stretch no segment covers (ADR 0017): a break, chatter, or speech the
 * transcript left out. Its own colour, so it reads as something to look at
 * and not as the bar's empty background.
 */
const NO_TEXT_COLOUR = "bg-violet-400";

/**
 * Above unchecked and finished segments, below a dispute and a single
 * approval. A short segment is widened to MIN_WIDTH_PX and would otherwise
 * cover a short stretch after it on a long recording; a stretch is something
 * to look at, so it wins over what nobody has looked at yet.
 */
const NO_TEXT_LAYER = "z-[15]";

const MIN_WIDTH_PX = 2;

/**
 * A pause shorter than a stretch without text (ADR 0017) is drawn as part of
 * the segment before it, so the breaths between segments do not stripe the
 * bar. From MIN_GAP_SECONDS on it is such a stretch and is drawn as one; half
 * a sample of tolerance keeps a pause of exactly that length on that side.
 */
const JOINED_BELOW_SECONDS = MIN_GAP_SECONDS - 0.5 / GAP_SAMPLE_RATE;

/**
 * Where a segment lies on the bar, as CSS. The left edge stops short of the
 * bar's end so that the minimum width of the last segment is not cut off.
 * Pure, so the layout a person relies on is testable without rendering.
 */
export function stripPlacement(
  span: Pick<StripSpan, "startSeconds" | "endSeconds">,
  /** Where the segment after it starts; null for the last one */
  nextStartSeconds: number | null,
  totalSeconds: number
): { left: string; width: string; minWidth: number } {
  const percent = (seconds: number) => Math.min(Math.max((seconds / totalSeconds) * 100, 0), 100);
  const joined =
    nextStartSeconds !== null && nextStartSeconds - span.endSeconds < JOINED_BELOW_SECONDS
      ? Math.max(nextStartSeconds, span.endSeconds)
      : span.endSeconds;
  const left = percent(span.startSeconds);
  return {
    left: `min(${left}%, calc(100% - ${MIN_WIDTH_PX}px))`,
    width: `${Math.max(percent(joined) - left, 0)}%`,
    minWidth: MIN_WIDTH_PX,
  };
}

interface CorrectionStripProps {
  spans: readonly StripSpan[];
  /** The span on screen, to mark where the person is */
  selectedOrdinal: number | null;
  /** The stretches no segment covers, drawn in their own colour */
  gaps?: readonly GapView[];
  /** The stretch on screen instead of a span, to mark where the person is */
  openGapStartSample?: number | null;
  onJumpGap?: (gap: GapView) => void;
  /** The others who have the recording open, to mark where each of them is */
  present?: readonly PresentPerson[];
  onJump: (span: StripSpan) => void;
}

/** The others by the segment they are on, in the order of the recording. */
export function presenceMarkers(
  present: readonly PresentPerson[]
): Array<{ spanId: string; startSeconds: number; people: PresentPerson[] }> {
  const bySpan = new Map<string, { spanId: string; startSeconds: number; people: PresentPerson[] }>();
  for (const person of present) {
    if (person.spanId === null || person.startSeconds === null) continue;
    const marker = bySpan.get(person.spanId) ?? {
      spanId: person.spanId,
      startSeconds: person.startSeconds,
      people: [],
    };
    marker.people.push(person);
    bySpan.set(person.spanId, marker);
  }
  return [...bySpan.values()].sort((a, b) => a.startSeconds - b.startSeconds);
}

const NOBODY: readonly PresentPerson[] = [];
const NO_GAPS: readonly GapView[] = [];

export function CorrectionStrip({
  spans,
  selectedOrdinal,
  gaps = NO_GAPS,
  openGapStartSample = null,
  present = NOBODY,
  onJump,
  onJumpGap,
}: CorrectionStripProps) {
  const t = useTranslations("correction.strip");
  // The bar is as long as the recording: a stretch after the last segment
  // reaches past it.
  const total = useMemo(
    () => [...spans, ...gaps].reduce((max, piece) => Math.max(max, piece.endSeconds), 0),
    [spans, gaps]
  );
  const openGap = openGapStartSample === null ? null : gaps.find((gap) => gap.startSample === openGapStartSample);
  const gapPieces = useMemo(
    () =>
      gaps.map((gap) => (
        <button
          key={gap.startSample}
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          title={formatClock(gap.startSeconds)}
          data-gap-start={gap.startSample}
          className={`absolute top-0 h-full cursor-pointer ${NO_TEXT_COLOUR} ${NO_TEXT_LAYER}`}
          style={stripPlacement(gap, null, total)}
        />
      )),
    [gaps, total]
  );
  const byId = useMemo(() => new Map(spans.map((span) => [span.spanId, span])), [spans]);
  const selected = selectedOrdinal === null ? null : spans.find((span) => span.ordinal === selectedOrdinal);
  const markers = useMemo(() => presenceMarkers(present), [present]);
  // Built once per strip, not per render: the page above re-renders on every
  // keystroke in the editor, and a long recording has several hundred pieces.
  // The click is handled once, on the bar, so the pieces depend on nothing else.
  const pieces = useMemo(
    () =>
      spans.map((span, index) => (
        <button
          // The strip is a pointer shortcut; the list and the next button
          // stay the keyboard route, so these are not tab stops.
          key={span.spanId}
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          title={formatClock(span.startSeconds)}
          data-span-id={span.spanId}
          data-state={span.state}
          className={`absolute top-0 h-full cursor-pointer ${COLOURS[span.state]} ${LAYER[span.state]}`}
          style={stripPlacement(span, spans[index + 1]?.startSeconds ?? null, total)}
        />
      )),
    [spans, total]
  );

  if (spans.length === 0 || total <= 0) return null;

  return (
    <div className="space-y-1.5" data-testid="correction-strip">
      {markers.length > 0 && (
        // Above the bar, so a badge never hides the state of the stretch it marks.
        <div
          className="flex h-5 w-full overflow-hidden [container-type:inline-size]"
          aria-label={t("present")}
          role="group"
          data-testid="correction-strip-presence"
        >
          {/*
            Each badge starts at its segment, or right after the badge before
            it when that one is in the way. The box before a badge is as wide
            as the badge's place on the strip and holds everything earlier,
            so it is never narrower than what it holds: earlier badges push
            a later one only when they actually reach it. The boxes give way
            at the right edge, so the last badges stay inside the strip.
          */}
          {markers.reduce<ReactNode>(
            (earlier, marker) => (
              <>
                <span
                  className="flex shrink grow-0 basis-[var(--at)]"
                  style={{ "--at": `${(marker.startSeconds / total) * 100}cqw` } as CSSProperties}
                  data-testid="correction-strip-presence-place"
                >
                  {earlier}
                </span>
                {/* One button per segment, so each person's place is its own target. */}
                <button
                  type="button"
                  className="flex shrink-0 gap-0.5 pr-0.5"
                  onClick={() => {
                    const target = byId.get(marker.spanId);
                    if (target) onJump(target);
                  }}
                >
                  {marker.people.map((person) => (
                    <PersonChip key={person.userId} name={person.name} editing={person.editing} />
                  ))}
                </button>
              </>
            ),
            null
          )}
        </div>
      )}
      <div
        role="group"
        aria-label={t("label")}
        className="relative isolate h-6 w-full overflow-hidden bg-muted"
        onClick={(event) => {
          const { spanId, gapStart } = (event.target as HTMLElement).dataset;
          const target = spanId ? byId.get(spanId) : undefined;
          if (target) onJump(target);
          const gap = gapStart ? gaps.find((candidate) => candidate.startSample === Number(gapStart)) : undefined;
          if (gap) onJumpGap?.(gap);
        }}
      >
        {pieces}
        {gapPieces}
        {markers.map((marker) => (
          <div
            key={marker.spanId}
            className="pointer-events-none absolute top-0 z-40 h-full w-0.5 bg-sky-600"
            style={{ left: `${(marker.startSeconds / total) * 100}%` }}
          />
        ))}
        {(openGap ?? selected) && (
          <div
            className="pointer-events-none absolute top-0 z-40 h-full w-0.5 bg-foreground"
            style={{ left: `${((openGap ?? selected)!.startSeconds / total) * 100}%` }}
            data-testid="correction-strip-marker"
          />
        )}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {(["done", "needs_second_approval", "needs_attention", "not_reviewed"] as const).map((state) => (
          <li key={state} className="flex items-center gap-1.5">
            <span className={`inline-block h-2.5 w-2.5 rounded-sm ${COLOURS[state]}`} />
            {t(state)}
          </li>
        ))}
        {gaps.length > 0 && (
          <li className="flex items-center gap-1.5" data-testid="correction-strip-no-text">
            <span className={`inline-block h-2.5 w-2.5 rounded-sm ${NO_TEXT_COLOUR}`} />
            {t("no_text")}
          </li>
        )}
      </ul>
    </div>
  );
}
