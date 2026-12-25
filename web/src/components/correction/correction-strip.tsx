"use client";

// A bar over the whole recording: every piece, segment or gap, at its own
// place, coloured by what it still needs. It shows where the gaps and the disputes are, which a
// list of several hundred segments cannot, and a click on it jumps there.

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { formatClock } from "@/lib/correction/format";
import { GAP_SAMPLE_RATE, MIN_GAP_SECONDS } from "@/lib/correction/gaps";
import type { PresentPerson, SpanState, StripSpan } from "./correction-types";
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
 * A gap nobody has looked at yet (ADR 0018): a break, chatter, or speech the
 * transcript left out. Its own colour, so the places the model wrote nothing
 * for can be found on the bar. Once somebody decides on it, it takes the
 * colour of its state like any other piece.
 */
const NO_TEXT_COLOUR = "bg-violet-400";

/**
 * Above unchecked and finished segments, below a dispute and a single
 * approval. A short segment is widened to MIN_WIDTH_PX and would otherwise
 * cover a short gap after it on a long recording.
 */
const NO_TEXT_LAYER = "z-[15]";

function isOpenGap(span: StripSpan): boolean {
  return span.kind === "GAP" && span.state === "not_reviewed";
}

const MIN_WIDTH_PX = 2;

/**
 * A pause too short to be a gap (ADR 0018) is drawn as part of the piece
 * before it, so the breaths between segments do not stripe the bar. From
 * MIN_GAP_SECONDS on it is a gap, a piece of its own; half a sample of
 * tolerance keeps a pause of exactly that length on that side.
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

/**
 * The room a badge's chips take, in rem: a little more than the widest two
 * initials need, with and without the pencil, and the gap after each chip.
 * In rem because a chip's padding and pencil grow with the browser's font size.
 */
const CHIP_REM = 2;
const EDITING_CHIP_REM = 2.75;
const CHIP_GAP_REM = 0.125;

/**
 * Where each badge starts in the row above the bar, as CSS: at its segment,
 * or after the badges before it when they reach that far. The last badges stay
 * inside the right edge; when there are more than fit, they are cut off there.
 * Computed rather than left to the layout, so the badges can be plain siblings
 * and one coming or going does not rebuild the others.
 */
export function badgePlaces(markers: ReturnType<typeof presenceMarkers>, totalSeconds: number): string[] {
  // The room taken by the badges before each one, and by all of them at the end.
  const before = [0];
  for (const { people } of markers) {
    const room = people.reduce(
      (sum, person) => sum + (person.editing ? EDITING_CHIP_REM : CHIP_REM) + CHIP_GAP_REM,
      0
    );
    before.push(before[before.length - 1] + room);
  }
  const all = before[markers.length];
  return markers.map((_, index) => {
    const reached = markers
      .slice(0, index + 1)
      .map((marker, at) => `${(marker.startSeconds / totalSeconds) * 100}% + ${before[index] - before[at]}rem`);
    return `clamp(${before[index]}rem, max(${reached.join(", ")}), 100% - ${all - before[index]}rem)`;
  });
}

const NOBODY: readonly PresentPerson[] = [];

export function CorrectionStrip({
  spans,
  selectedOrdinal,
  present = NOBODY,
  onJump,
}: CorrectionStripProps) {
  const t = useTranslations("correction.strip");
  // The bar is as long as the recording: its last piece ends where the audio does.
  const total = useMemo(() => spans.reduce((max, span) => Math.max(max, span.endSeconds), 0), [spans]);
  const hasGaps = useMemo(() => spans.some((span) => span.kind === "GAP"), [spans]);
  const byId = useMemo(() => new Map(spans.map((span) => [span.spanId, span])), [spans]);
  const selected = selectedOrdinal === null ? null : spans.find((span) => span.ordinal === selectedOrdinal);
  const markers = useMemo(() => presenceMarkers(present), [present]);
  const places = useMemo(() => badgePlaces(markers, total), [markers, total]);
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
          data-kind={span.kind}
          className={`absolute top-0 h-full cursor-pointer ${
            isOpenGap(span) ? `${NO_TEXT_COLOUR} ${NO_TEXT_LAYER}` : `${COLOURS[span.state]} ${LAYER[span.state]}`
          }`}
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
          className="relative h-5 w-full overflow-hidden"
          aria-label={t("present")}
          role="group"
          data-testid="correction-strip-presence"
        >
          {/*
            One button per segment, so each person's place is its own target.
            Siblings keyed by segment: a focused badge stays the same button
            while others come and go, and Enter opens the segment it names.
          */}
          {markers.map((marker, index) => (
            <button
              key={marker.spanId}
              type="button"
              className="absolute top-0 flex w-max gap-0.5 pr-0.5"
              style={{ left: places[index] }}
              onClick={() => {
                const target = byId.get(marker.spanId);
                if (target) onJump(target);
              }}
            >
              {marker.people.map((person) => (
                <PersonChip key={person.userId} name={person.name} editing={person.editing} />
              ))}
            </button>
          ))}
        </div>
      )}
      <div
        role="group"
        aria-label={t("label")}
        className="relative isolate h-6 w-full overflow-hidden bg-muted"
        onClick={(event) => {
          const { spanId } = (event.target as HTMLElement).dataset;
          const target = spanId ? byId.get(spanId) : undefined;
          if (target) onJump(target);
        }}
      >
        {pieces}
        {markers.map((marker) => (
          <div
            key={marker.spanId}
            className="pointer-events-none absolute top-0 z-40 h-full w-0.5 bg-sky-600"
            style={{ left: `${(marker.startSeconds / total) * 100}%` }}
          />
        ))}
        {selected && (
          <div
            className="pointer-events-none absolute top-0 z-40 h-full w-0.5 bg-foreground"
            style={{ left: `${(selected.startSeconds / total) * 100}%` }}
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
        {hasGaps && (
          <li className="flex items-center gap-1.5" data-testid="correction-strip-no-text">
            <span className={`inline-block h-2.5 w-2.5 rounded-sm ${NO_TEXT_COLOUR}`} />
            {t("no_text")}
          </li>
        )}
      </ul>
    </div>
  );
}
