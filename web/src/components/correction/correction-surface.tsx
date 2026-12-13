"use client";

// The working surface: one segment at a time, with its audio and its text.
// A corrector listens, fixes the text if needed and approves. Text somebody
// else approved can be disapproved instead of given its second approval. After a decision the
// surface moves on by itself to the next segment still waiting for this
// person. Everything a corrector does here is one deliberate command
// carrying the revision they were looking at.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { useSearchParams } from "next/navigation";
import { ArrowRight, Check, Flag, Pause, Play, Share2, ThumbsDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { ApiError, fetchJson } from "@/lib/api/fetch-json";
import { shareOrCopyLink } from "@/lib/share-link";
import {
  buildAudioUrl,
  buildCorrectionPagePath,
  buildCorrectionSpanCommentsUrl,
  buildCorrectionSpanUrl,
  buildCorrectionSpansUrl,
  buildCorrectionStripUrl,
} from "@/lib/api/recording-urls";
import { AudioPlayer } from "@/components/player/audio-player";
import type { AudioPlayerHandle } from "@/components/player/audio-player-types";
import { formatClock } from "@/lib/correction/format";
import {
  MIN_HEARD_FRACTION_FOR_TRAINING,
  PlaybackTracker,
  speechRegionsInSeconds,
} from "@/lib/correction/playback-coverage";
import { isCarriedOverActor } from "@/lib/correction/system-actor";
import { CorrectionStrip } from "./correction-strip";
import { PersonChip } from "./person-chip";
import {
  CorrectionGapAudio,
  CorrectionGapPanel,
  CorrectionGapRow,
  gapEndingAt,
  gapProgress,
  useCorrectionGaps,
} from "./correction-gap";
import type { GapView } from "./correction-types";
import { useCorrectionPresence } from "./use-correction-presence";
import { PRESENCE_HEARTBEAT_SECONDS } from "@/lib/correction/presence-window";
import { CorrectionFlags, type FlagToggle } from "./correction-flags";
import { CorrectionGuideDialog } from "./correction-guide-dialog";
import { useCorrectionDrafts } from "@/contexts/correction-drafts-context";
import {
  CorrectionSpanAudio,
  PLAYBACK_RATES,
  canResumeSpan,
  regionIndexAt,
  spanAudioRegions,
  spanPlaybackAction,
  type TimeSubscription,
} from "./correction-span-audio";
import {
  spanCommandResultSchema,
  spanHistorySchema,
  spanPageSchema,
  spanStripSchema,
  type PresentPerson,
  type SpanPage,
  type SpanState,
  type SpanView,
  type StripSpan,
  type WorkspaceSummary,
} from "./correction-types";

const PAGE_SIZE = 200;

/** Where the list starts: at a page offset, or on the page holding a linked segment. */
type SpanListAnchor = { offset: number } | { segment: string };

function pageOffsetOf(ordinal: number): number {
  return Math.floor(ordinal / PAGE_SIZE) * PAGE_SIZE;
}

/**
 * Drop a shared link from the address once it has opened its segment, so the
 * address does not keep naming a segment the person has since left.
 */
function dropSegmentLink() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("segment")) return;
  url.searchParams.delete("segment");
  // Next copies its internal history state and updates useSearchParams.
  // Passing the existing Next state would bypass that notification.
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

// Scroll only the segment list. Element.scrollIntoView() would also scroll
// the page whenever the list item is outside the viewport.
function revealInList(list: HTMLElement, item: HTMLElement) {
  const listRect = list.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  if (itemRect.top < listRect.top) list.scrollTop -= listRect.top - itemRect.top;
  else if (itemRect.bottom > listRect.bottom) list.scrollTop += itemRect.bottom - listRect.bottom;
}

/**
 * Where to go after a decision: the next span still waiting for this person
 * after the one just decided, wrapping round to the start. `wantsMe` comes
 * from the server, so the rule for what still wants a person is not restated
 * here. The span just decided never counts, so a span this person objected
 * to does not bring them straight back to it.
 */
const NO_SPANS: ReadonlySet<string> = new Set();

export function nextWaitingSpan(
  spans: readonly StripSpan[],
  from: { spanId: string; ordinal: number },
  /**
   * Segments somebody else is editing right now. They are passed over while
   * anything else waits, so two people do not type into the same segment;
   * when nothing else waits, they are still where the work is.
   */
  avoid: ReadonlySet<string> = NO_SPANS
): StripSpan | null {
  const find = (skip: ReadonlySet<string>) => {
    let after: StripSpan | null = null;
    let first: StripSpan | null = null;
    for (const span of spans) {
      if (!span.wantsMe || span.spanId === from.spanId || skip.has(span.spanId)) continue;
      if (span.ordinal > from.ordinal && (!after || span.ordinal < after.ordinal)) after = span;
      if (!first || span.ordinal < first.ordinal) first = span;
    }
    return after ?? first;
  };
  return find(avoid) ?? (avoid.size > 0 ? find(NO_SPANS) : null);
}

interface CorrectionSurfaceProps {
  catalogId: string;
  hash: string;
  userId: string;
  workspace: WorkspaceSummary;
  /** Where this person should pick the work up, if anywhere */
  resume: { spanId: string; ordinal: number } | null;
  /** The catalog's correction guide, in Markdown */
  guide: string;
  onChanged: () => void;
}

interface SpanCommandInput {
  span: SpanView;
  action: "approve" | "disapprove" | "withdraw" | "save_and_approve";
  text?: string;
  /** Exact local wording settled by this command, to preserve typing made while it runs. */
  draftToClear?: string;
  /** Minted when the person acts, so a retried request replays rather than repeats */
  idempotencyKey: string;
  /** What the person heard of the span, measured when they acted (ADR 0012) */
  playback?: PlaybackReport;
  /** A note written beside the text, sent once the decision is stored. */
  note?: string;
}

type PlaybackReport = ReturnType<PlaybackTracker["report"]>;

/** Playback shares change often; the meter moves in steps so nothing re-renders per tick. */
const HEARD_STEP = 0.05;

/** The share of the regions played, floored to a step; never above the exact share. */
function steppedHeard(tracker: PlaybackTracker, regions: readonly (readonly [number, number])[]): number {
  const coverage = tracker.played.coverage(regions);
  return Math.min(1, Math.floor(coverage / HEARD_STEP + 1e-9) * HEARD_STEP);
}

/**
 * How much of the span this person has heard, and what is still needed
 * before approving. Follows the player through the time subscription, so
 * its ticks re-render this line only, not the list and the strip above it.
 */
function HeardMeter({
  span,
  tracker,
  subscribeTime,
  mustListen,
  playRequested,
  onPlay,
}: {
  span: SpanView;
  tracker: PlaybackTracker;
  subscribeTime: TimeSubscription;
  mustListen: boolean;
  playRequested: boolean;
  onPlay: () => void;
}) {
  const t = useTranslations("correction");
  const regions = useMemo(() => speechRegionsInSeconds(span), [span]);
  const [heard, setHeard] = useState(() => steppedHeard(tracker, regions));
  // Only whether the span can be resumed, not the time itself, so the meter
  // re-renders when that flips rather than on every time update.
  const [resumable, setResumable] = useState(false);
  useEffect(() => {
    const measure = (time: number) => {
      const next = steppedHeard(tracker, regions);
      setHeard((current) => (current === next ? current : next));
      setResumable(canResumeSpan(span, time));
    };
    return subscribeTime(measure);
  }, [span, tracker, regions, subscribeTime]);
  const playbackAction = spanPlaybackAction(playRequested, resumable);

  return (
    <div
      className={`flex flex-wrap items-center gap-2 text-xs ${mustListen ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}
      data-testid="correction-heard"
      data-heard={heard.toFixed(2)}
    >
      <span>{t("heard", { percent: Math.round(heard * 100) })}</span>
      {mustListen && (
        <>
          <span>
            {t("listenBeforeApprove", {
              percent: Math.round(MIN_HEARD_FRACTION_FOR_TRAINING * 100),
            })}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs"
            onClick={onPlay}
            data-native-space
          >
            {playRequested ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            {t(`audio.${playbackAction}`)}
          </Button>
        </>
      )}
    </div>
  );
}

function stateVariant(state: SpanState): "default" | "secondary" | "destructive" | "outline" {
  switch (state) {
    case "done":
      return "default";
    case "needs_attention":
      return "destructive";
    case "needs_second_approval":
      return "secondary";
    default:
      return "outline";
  }
}

export function CorrectionSurface({
  catalogId,
  hash,
  userId,
  workspace,
  resume,
  guide,
  onChanged,
}: CorrectionSurfaceProps) {
  const t = useTranslations("correction");
  const format = useFormatter();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const localDrafts = useCorrectionDrafts(userId, workspace.id);
  // The span the surface just moved to after a decision, whose audio starts
  // as soon as it is on screen. Listening comes first anyway, so this saves
  // a click on every span.
  const [playOnArrival, setPlayOnArrival] = useState<string | null>(null);
  // The note for a disapproval, and the audio flags, each open on request.
  const [noteOpen, setNoteOpen] = useState(false);
  const [flagsOpen, setFlagsOpen] = useState(false);

  // A shared link, `?segment=<span ID>`, opens on that segment. It is read
  // when the page opens and never written: the share button, not the
  // address, is how a segment is shared.
  const searchParams = useSearchParams();
  const [linkedSpanId] = useState(() => searchParams.get("segment") || null);
  // Nobody finishes a three-hour recording in a sitting, so without a link
  // the surface opens on the first span that still wants this person rather
  // than on the first span of the recording.
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(
    linkedSpanId ?? resume?.spanId ?? null
  );
  // Where the list starts. Captured at first: the resume position moves as
  // work is done, and following it would restart the list from a different
  // page under the person. Only a deliberate jump moves it. For a link the
  // server finds the page holding the segment.
  const [anchor, setAnchor] = useState<SpanListAnchor>(() =>
    linkedSpanId ? { segment: linkedSpanId } : { offset: resume ? pageOffsetOf(resume.ordinal) : 0 }
  );
  const [draft, setDraft] = useState("");
  // A stretch no segment covers, open in place of the segment (ADR 0017).
  // The segment stays selected underneath, and clicking it comes back to it.
  const [openGapStart, setOpenGapStart] = useState<number | null>(null);
  const openGapRef = useRef<number | null>(null);
  useEffect(() => {
    openGapRef.current = openGapStart;
  }, [openGapStart]);
  const { gaps, mark: markGap } = useCorrectionGaps(catalogId, hash, workspace.id);
  const openGap = useMemo(
    () => (openGapStart === null ? null : (gaps.find((gap) => gap.startSample === openGapStart) ?? null)),
    [gaps, openGapStart]
  );
  const gapStanding = useMemo(() => gapProgress(gaps), [gaps]);
  // Whether the selected span still needs listening before it can be
  // approved. The share itself is shown by HeardMeter, which follows the
  // player on its own; the surface only re-renders when the gate flips.
  const [mustListen, setMustListen] = useState(true);
  // Set when the stored text moved under a draft. It stays until the person
  // acts or moves on, and while it is set the current stored text is shown
  // beside the editor.
  const [conflict, setConflict] = useState(false);
  const [commentBody, setCommentBody] = useState("");
  // What this person has played on this page, for the playback each approve
  // or disapprove reports (ADR 0012). Only continuous playing counts. State,
  // not a ref, because the render that selects a span reads it for the gate.
  const [playback] = useState(() => new PlaybackTracker());
  const playingRef = useRef(false);
  const playerRef = useRef<AudioPlayerHandle>(null);
  // Playing, or about to: what the span buttons offer and what they do.
  const [playRequested, setPlayRequested] = useState(false);
  const [rate, setRate] = useState<number>(1);

  // The playback time reaches the parts that follow it through a
  // subscription, not state, so the surface does not re-render four times a
  // second while audio plays.
  const currentTimeRef = useRef(0);
  const timeListenersRef = useRef(new Set<(time: number) => void>());
  const subscribeTime = useCallback<TimeSubscription>((listener) => {
    const listeners = timeListenersRef.current;
    listeners.add(listener);
    // A part mounted for a new selection starts from where the audio is; the
    // seek that positioned it may have been announced before it subscribed.
    listener(currentTimeRef.current);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  // The audio's exact position while it plays, for the word highlight: time
  // updates arrive about four times a second, slower than words are spoken.
  const readPlayingTime = useCallback(
    () => (playingRef.current ? (playerRef.current?.getCurrentTime() ?? null) : null),
    []
  );

  // The player re-subscribes its media listeners whenever these change, which
  // would also drop its frame-precise excerpt stop, so they stay stable and
  // read the current rate from a ref instead of closing over it.
  const rateRef = useRef(rate);
  useEffect(() => {
    rateRef.current = rate;
  }, [rate]);
  // The speech of the span on screen, for the heard meter; a ref so the time
  // callback stays stable and keeps the player's media listeners in place.
  const selectedRegionsRef = useRef<[number, number][]>([]);
  const measureHeard = useCallback(() => {
    const heard = steppedHeard(playback, selectedRegionsRef.current);
    const next = heard < MIN_HEARD_FRACTION_FOR_TRAINING;
    setMustListen((current) => (current === next ? current : next));
  }, [playback]);
  const handlePlayerTime = useCallback(
    (time: number) => {
      currentTimeRef.current = time;
      // Observe before notifying, so the meter reads the interval this tick added.
      if (playingRef.current) playback.observe(time, rateRef.current);
      else playback.interrupt();
      timeListenersRef.current.forEach((listener) => listener(time));
      if (playingRef.current) measureHeard();
    },
    [measureHeard, playback]
  );
  const handlePlayerPlaying = useCallback((playing: boolean) => {
    playingRef.current = playing;
    const time = playerRef.current?.getCurrentTime();
    if (time !== undefined) {
      currentTimeRef.current = time;
      timeListenersRef.current.forEach((listener) => listener(time));
    }
    if (playing) {
      // The first time update after play lands a quarter second in; seeding
      // the tracker with the position play started from counts that lead,
      // which a span of a second or two could otherwise never cover.
      playback.observe(currentTimeRef.current, rateRef.current);
    } else {
      playback.interrupt();
    }
  }, [playback]);
  const handlePlayerSeek = useCallback(() => playback.interrupt(), [playback]);

  const [seekRequest, setSeekRequest] = useState<{
    spanId: string;
    time: number;
    end: number;
    key: number;
    autoPlay: boolean;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const selectedListItemRef = useRef<HTMLButtonElement | null>(null);
  const openGapRowRef = useRef<HTMLButtonElement | null>(null);
  // The span on screen, for callbacks that outlive the render they came from.
  const selectedIdRef = useRef<string | null>(null);
  // A command whose outcome is not known yet: the response was lost, or the
  // server could not answer. Repeating the same action reuses its key, so
  // the server replays what it recorded instead of refusing a stale revision.
  const pendingCommandRef = useRef<{
    spanId: string;
    revisionId: string;
    action: SpanCommandInput["action"];
    text: string | undefined;
    key: string;
  } | null>(null);

  // The list always holds the whole recording, so the segment being worked on
  // is always in it. Finding the segments that want attention is the job of
  // the strip and of moving on after a decision, not of a narrower list whose
  // members would change with every decision.
  const spansQuery = useInfiniteQuery<SpanPage>({
    queryKey: ["correction-spans", catalogId, hash, workspace.id, anchor],
    initialPageParam: anchor,
    queryFn: async ({ pageParam }) =>
      fetchJson<SpanPage>(
        buildCorrectionSpansUrl(catalogId, hash, {
          ...(pageParam as SpanListAnchor),
          limit: PAGE_SIZE,
        }),
        { schema: spanPageSchema }
      ),
    getNextPageParam: (lastPage): SpanListAnchor | undefined => {
      const next = lastPage.offset + lastPage.spans.length;
      return next < lastPage.total ? { offset: next } : undefined;
    },
    // The list can start in the middle of the recording, so it loads in both
    // directions: pages before the resume position are reachable too.
    getPreviousPageParam: (firstPage): SpanListAnchor | undefined =>
      firstPage.offset > 0 ? { offset: Math.max(0, firstPage.offset - PAGE_SIZE) } : undefined,
  });

  const spans = useMemo(
    () => spansQuery.data?.pages.flatMap((page) => page.spans) ?? [],
    [spansQuery.data]
  );

  const selected = useMemo(
    () => spans.find((span) => span.id === selectedSpanId) ?? spans[0] ?? null,
    [spans, selectedSpanId]
  );
  useEffect(() => {
    if (linkedSpanId && selected?.id === linkedSpanId) dropSegmentLink();
  }, [linkedSpanId, selected?.id]);
  useEffect(() => {
    if (listRef.current && selectedListItemRef.current) {
      revealInList(listRef.current, selectedListItemRef.current);
    }
  }, [selected?.id]);

  // A fresh selection restores any local draft and positions the audio on
  // the span without playing it. When the revision moves under the same span
  // while the draft is dirty, the draft is kept and flagged as a conflict,
  // whatever caused the refresh: the wording is work that would be lost. A
  // clean draft simply follows the stored text. State is adjusted during
  // render, keyed on the span and revision the draft belongs to.
  const [draftFor, setDraftFor] = useState<{
    spanId: string;
    revisionId: string;
    baseText: string;
  } | null>(null);
  if (
    selected &&
    (draftFor?.spanId !== selected.id || draftFor.revisionId !== selected.revisionId)
  ) {
    const spanChanged = draftFor?.spanId !== selected.id;
    if (spanChanged) {
      // A draft kept for this span comes back, flagged as a conflict when the
      // stored text moved away from the text it was written against. The
      // baseline is compared rather than the revision: a draft already flagged
      // once records the newer revision, and leaving and returning must not
      // clear the flag. A draft that says what the span now says is no
      // unsaved work; the effect below drops it.
      const saved = localDrafts.drafts[selected.id];
      const restored =
        saved?.text && saved.text.text.trim() !== selected.text.trim() ? saved.text : undefined;
      setDraftFor({
        spanId: selected.id,
        revisionId: selected.revisionId,
        baseText: restored?.baseText ?? selected.text,
      });
      setConflict(Boolean(restored && restored.baseText.trim() !== selected.text.trim()));
      setCommentBody(saved?.comment ?? "");
      // A note being written, and flags already set, stay in view.
      setNoteOpen(Boolean(saved?.comment));
      setFlagsOpen((selected.flags ?? []).length > 0);
      setDraft(restored?.text ?? selected.text);
      // The gate follows the span in the same render, so the approve button
      // never shows the previous span's listening for even one frame.
      setMustListen(
        steppedHeard(playback, speechRegionsInSeconds(selected)) < MIN_HEARD_FRACTION_FOR_TRAINING
      );
      // Under an open stretch the audio stays on the stretch: a bar click on
      // one whose page had to load changes the segment underneath.
      if (openGapStart === null && seekRequest?.spanId !== selected.id) {
        // A span reached by moving on after a decision, from a page that had
        // to load first, starts playing here.
        setSeekRequest({
          spanId: selected.id,
          time: selected.startSeconds,
          end: selected.endSeconds,
          key: (seekRequest?.key ?? 0) + 1,
          autoPlay: playOnArrival === selected.id,
        });
      }
      if (playOnArrival !== null) setPlayOnArrival(null);
    } else if (draft.trim() === selected.text.trim()) {
      // The new revision says what the draft says: this person's own save
      // landing, or somebody saving the same wording. Nothing to flag.
      setDraftFor({ ...draftFor, revisionId: selected.revisionId, baseText: selected.text });
      setConflict(false);
    } else if (draft.trim() !== draftFor.baseText.trim()) {
      // Dirty: keep the wording, and keep the baseline it was measured
      // against so later refreshes still see it as unsaved work.
      setDraftFor({ ...draftFor, revisionId: selected.revisionId });
      setConflict(true);
    } else {
      // Clean: follow the stored text, and move the baseline with it so the
      // next revision is measured against this one.
      setDraftFor({ ...draftFor, revisionId: selected.revisionId, baseText: selected.text });
      setDraft(selected.text);
    }
  }

  // The time callback measures against the span on screen; a span revisited
  // on the same page keeps what was heard of it, because the tracker
  // remembers every interval played since the page opened.
  const selectedRegions = useMemo(() => (selected ? speechRegionsInSeconds(selected) : []), [selected]);
  useEffect(() => {
    selectedRegionsRef.current = selectedRegions;
    measureHeard();
  }, [selectedRegions, measureHeard]);

  // A kept draft that says what the span now says is no unsaved work any
  // more: somebody saved that wording meanwhile, or this person's own save
  // landed after they moved on. Dropping it ends its badge.
  const clearLocalText = localDrafts.clearText;
  const selectedDraftText = selected ? localDrafts.drafts[selected.id]?.text?.text : undefined;
  useEffect(() => {
    if (selected && selectedDraftText !== undefined && selectedDraftText.trim() === selected.text.trim()) {
      clearLocalText(selected.id, selectedDraftText);
    }
  }, [selected, selectedDraftText, clearLocalText]);

  const historyQuery = useQuery({
    queryKey: ["correction-span-history", catalogId, hash, selected?.id],
    queryFn: async () =>
      fetchJson(buildCorrectionSpanUrl(catalogId, hash, selected!.id), {
        schema: spanHistorySchema,
      }),
    enabled: Boolean(selected?.id),
  });

  const playSpan = useCallback((span: SpanView) => {
    playback.interrupt();
    setSeekRequest((previous) => ({
      spanId: span.id,
      time: span.startSeconds,
      end: span.endSeconds,
      key: (previous?.key ?? 0) + 1,
      autoPlay: true,
    }));
  }, [playback]);

  /** Play part of a span: a region, from a word, or a few seconds back. */
  const playRange = useCallback((span: SpanView, start: number, end: number) => {
    playback.interrupt();
    setSeekRequest((previous) => ({
      spanId: span.id,
      time: Math.max(span.startSeconds, start),
      end: Math.min(span.endSeconds, end),
      key: (previous?.key ?? 0) + 1,
      autoPlay: true,
    }));
  }, [playback]);

  const toggleSpanPlayback = useCallback((span: SpanView) => {
    const player = playerRef.current;
    if (!player) return;
    if (player.isPlayRequested()) {
      player.pause();
      return;
    }
    // Anywhere inside the span plays on from there to its end; a finished or
    // unrelated position starts the span over.
    const time = player.getCurrentTime();
    if (time >= span.startSeconds && time < span.endSeconds) {
      player.play(span.endSeconds);
    } else {
      playSpan(span);
    }
  }, [playSpan]);

  const playRegion = useCallback(
    (span: SpanView, direction: "previous" | "current" | "next") => {
      const regions = spanAudioRegions(span);
      if (regions.length === 0) return;
      const index = regionIndexAt(regions, currentTimeRef.current);
      const target =
        direction === "previous"
          ? Math.max(0, index - 1)
          : direction === "next"
            ? Math.min(regions.length - 1, index + 1)
            : index;
      playRange(span, regions[target].start, regions[target].end);
    },
    [playRange]
  );

  /** Replay from three seconds back, or the span's last three once past its end. */
  const playBack = useCallback(
    (span: SpanView) => {
      const back = Math.min(span.endSeconds, Math.max(span.startSeconds, currentTimeRef.current - 3));
      const start = back < span.endSeconds ? back : Math.max(span.startSeconds, span.endSeconds - 3);
      playRange(span, start, span.endSeconds);
    },
    [playRange]
  );

  /** Play part of the open stretch. */
  const playGapRange = useCallback((gap: GapView, start: number, end: number, autoPlay = true) => {
    playback.interrupt();
    setSeekRequest((previous) => ({
      spanId: `gap:${gap.startSample}`,
      time: Math.max(gap.startSeconds, start),
      end: Math.min(gap.endSeconds, end),
      key: (previous?.key ?? 0) + 1,
      autoPlay,
    }));
  }, [playback]);

  const openGapRow = useCallback((gap: GapView) => {
    if (openGapRef.current === gap.startSample) return;
    playerRef.current?.pause();
    openGapRef.current = gap.startSample;
    setOpenGapStart(gap.startSample);
    playGapRange(gap, gap.startSeconds, gap.endSeconds, false);
  }, [playGapRange]);

  const toggleGapPlayback = useCallback((gap: GapView) => {
    const player = playerRef.current;
    if (!player) return;
    if (player.isPlayRequested()) {
      player.pause();
      return;
    }
    const time = player.getCurrentTime();
    if (time >= gap.startSeconds && time < gap.endSeconds) player.play(gap.endSeconds);
    else playGapRange(gap, gap.startSeconds, gap.endSeconds);
  }, [playGapRange]);

  const gapBack = useCallback((gap: GapView) => {
    const back = Math.max(gap.startSeconds, Math.min(gap.endSeconds, currentTimeRef.current) - 3);
    playGapRange(gap, back, gap.endSeconds);
  }, [playGapRange]);

  const cycleRate = useCallback(() => {
    setRate((current) => {
      const index = PLAYBACK_RATES.indexOf(current as (typeof PLAYBACK_RATES)[number]);
      return PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length];
    });
  }, []);

  const selectSpan = useCallback(
    (span: SpanView, play = false) => {
      // The span on screen keeps its position and playback: clicking it
      // again must not throw away where the person paused.
      if (span.id === selectedIdRef.current && openGapRef.current === null) return;
      playerRef.current?.pause();
      playback.interrupt();
      openGapRef.current = null;
      setOpenGapStart(null);
      setSelectedSpanId(span.id);
      setSeekRequest((previous) => ({
        spanId: span.id,
        time: span.startSeconds,
        end: span.endSeconds,
        key: (previous?.key ?? 0) + 1,
        autoPlay: play,
      }));
    },
    [playback]
  );

  const stripKey = useMemo(() => ["correction-strip", catalogId, hash, workspace.id], [catalogId, hash, workspace.id]);
  const stripQuery = useQuery({
    queryKey: stripKey,
    queryFn: async () =>
      fetchJson(buildCorrectionStripUrl(catalogId, hash), { schema: spanStripSchema }),
  });

  // An empty strip says nothing about the spans; it is treated as not loaded.
  const stripSpans = stripQuery.data && stripQuery.data.spans.length > 0 ? stripQuery.data.spans : null;
  const waitingIds = useMemo(
    () => new Set((stripSpans ?? []).filter((span) => span.wantsMe).map((span) => span.spanId)),
    [stripSpans]
  );

  // Where the others are. This person counts as editing while the text on
  // screen differs from the stored text, which is when a second editor of
  // the same segment would run into a conflict.
  const present = useCorrectionPresence(
    catalogId,
    hash,
    workspace.id,
    openGap ? null : (selected?.id ?? null),
    selected && !openGap ? draft.trim() !== selected.text.trim() : false
  );
  const presentBySpan = useMemo(() => {
    const bySpan = new Map<string, PresentPerson[]>();
    for (const person of present) {
      if (person.spanId) bySpan.set(person.spanId, [...(bySpan.get(person.spanId) ?? []), person]);
    }
    return bySpan;
  }, [present]);
  const editedByOthers = useMemo(
    () => new Set(present.filter((person) => person.editing && person.spanId).map((person) => person.spanId as string)),
    [present]
  );

  // Go to a segment wherever it is. One already in the list is just selected;
  // one that is not reloads the list around its page.
  const jumpTo = useCallback(
    (target: { spanId: string; ordinal: number }, play = false) => {
      const loaded = spans.find((span) => span.id === target.spanId);
      if (loaded) {
        selectSpan(loaded, play);
        return;
      }
      playerRef.current?.pause();
      playback.interrupt();
      openGapRef.current = null;
      setOpenGapStart(null);
      setAnchor({ offset: pageOffsetOf(target.ordinal) });
      setSelectedSpanId(target.spanId);
      setPlayOnArrival(play ? target.spanId : null);
    },
    [spans, selectSpan, playback]
  );

  // Move on from the span a decision was made on, to the next span still
  // waiting for this person, and play it. Anchored on that span rather than
  // on whatever is selected now, and only while it is still the selection:
  // the sidebar stays clickable during a command, and somebody who has
  // already moved on must not be moved again. The strip has just been
  // refreshed, so it already counts the decision.
  const advance = useCallback(
    async (from: { spanId: string; ordinal: number }) => {
      if (selectedIdRef.current !== from.spanId) return;
      const strip = queryClient.getQueryData<{ spans: StripSpan[] }>(stripKey);
      if (strip && strip.spans.length > 0) {
        const next = nextWaitingSpan(strip.spans, from, editedByOthers);
        if (next) jumpTo(next, true);
        else toast({ description: t("nothingLeft") });
        return;
      }

      // Without the strip, the next span in the recording.
      const index = spans.findIndex((span) => span.id === from.spanId);
      if (index < 0) return;
      const next = spans[index + 1];
      if (next) {
        selectSpan(next, true);
        return;
      }
      if (!spansQuery.hasNextPage) return;
      const fetched = await spansQuery.fetchNextPage();
      const first = fetched.data?.pages.at(-1)?.spans[0];
      if (first && selectedIdRef.current === from.spanId) selectSpan(first, true);
    },
    [queryClient, stripKey, editedByOthers, jumpTo, toast, t, spans, selectSpan, spansQuery]
  );

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({
      queryKey: ["correction-spans", catalogId, hash, workspace.id],
    });
    await queryClient.invalidateQueries({
      queryKey: ["correction-span-history", catalogId, hash],
    });
    await queryClient.invalidateQueries({
      queryKey: ["correction-strip", catalogId, hash],
    });
    // Marks on stretches are shared, so a co-corrector's show up as well.
    await queryClient.invalidateQueries({
      queryKey: ["correction-gaps", catalogId, hash],
    });
    onChanged();
  }, [queryClient, catalogId, hash, workspace.id, onChanged]);

  // With somebody else in the recording, their saves are fetched at the pace
  // of the heartbeat, so a changed segment shows before this person acts on
  // it. Alone, nothing is fetched: nobody else can change anything.
  const othersPresent = present.length > 0;
  useEffect(() => {
    if (!othersPresent) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, PRESENCE_HEARTBEAT_SECONDS * 1000);
    return () => clearInterval(timer);
  }, [othersPresent, refresh]);
  // Somebody who saves and leaves between two of those fetches takes the
  // timer with them, so the moment the last of the others is gone is one
  // more occasion to fetch what they left behind.
  const hadOthersRef = useRef(false);
  useEffect(() => {
    if (hadOthersRef.current && !othersPresent) void refresh();
    hadOthersRef.current = othersPresent;
  }, [othersPresent, refresh]);

  const command = useMutation({
    mutationFn: async (input: SpanCommandInput) =>
      fetchJson(buildCorrectionSpanUrl(catalogId, hash, input.span.id), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: input.action,
          expectedRevisionId: input.span.revisionId,
          text: input.text,
          idempotencyKey: input.idempotencyKey,
          playback: input.playback,
        }),
        schema: spanCommandResultSchema,
      }),
    onSuccess: async (result, variables) => {
      pendingCommandRef.current = null;
      if (variables.draftToClear !== undefined) {
        localDrafts.clearText(variables.span.id, variables.draftToClear);
      }
      // The server canonicalizes whitespace and Unicode before saving. Adopt
      // its returned wording only while the submitted draft is still on screen;
      // a newer local edit or another selected span belongs to the person.
      if (variables.action === "save_and_approve" && selectedIdRef.current === variables.span.id) {
        setDraft((current) => (current === variables.text ? result.text : current));
      }
      // The saved wording is the new baseline at once, so the span does not
      // look edited between the save and the refetched list.
      setDraftFor((current) =>
        current && current.spanId === variables.span.id
          ? { ...current, revisionId: result.revisionId, baseText: result.text }
          : current
      );
      // The sidebar stays usable while the command runs. Its result only
      // settles the conflict on the span it was issued for.
      if (selectedIdRef.current === variables.span.id) setConflict(false);
      // The note follows a stored decision, against the revision it settled.
      // A refused submission therefore leaves the note a draft, and a note
      // that fails to send stays one too; its own handler says so.
      if (variables.note) {
        await comment
          .mutateAsync({ span: { ...variables.span, revisionId: result.revisionId }, body: variables.note })
          .catch(() => undefined);
      }
      await refresh();
      // A decision is the end of the person's work on the span; withdrawing
      // one is not, so it stays.
      if (variables.action !== "withdraw") {
        await advance({ spanId: variables.span.id, ordinal: variables.span.ordinal });
      }
    },
    onError: async (error, variables) => {
      // A definite answer settles the command; a lost connection or a server
      // failure does not, and the key stays for a retry.
      if (error instanceof ApiError && error.status < 500) {
        pendingCommandRef.current = null;
      }
      if (error instanceof ApiError && error.status === 409) {
        const payload = error.payload as { code?: string } | undefined;
        if (payload?.code === "REVISION_CONFLICT") {
          // The refresh brings the newer revision; a dirty draft is then kept
          // and flagged, so the author decides whether their change applies.
          if (selectedIdRef.current === variables.span.id) setConflict(true);
          await refresh();
          toast({ description: t("conflict"), variant: "destructive" });
          return;
        }
        if (payload?.code === "WORKSPACE_LOCKED") {
          // A publication or another writer holds the workspace; the draft
          // stays and the refresh shows the publication's state.
          await refresh();
          toast({ description: t("workspaceLocked"), variant: "destructive" });
          return;
        }
      }
      toast({
        description: error instanceof Error ? error.message : String(error),
        variant: "destructive",
      });
    },
  });

  const issue = useCallback(
    (span: SpanView, action: SpanCommandInput["action"], text?: string, note?: string) => {
      const pending = pendingCommandRef.current;
      const key =
        pending &&
        pending.spanId === span.id &&
        pending.revisionId === span.revisionId &&
        pending.action === action &&
        pending.text === text
          ? pending.key
          : crypto.randomUUID();
      pendingCommandRef.current = { spanId: span.id, revisionId: span.revisionId, action, text, key };
      // Approvals and disapprovals report what was heard of this span; the
      // measurement is never a condition for deciding.
      const report = action === "withdraw" ? undefined : playback.report(speechRegionsInSeconds(span));
      const draftText = localDrafts.drafts[span.id]?.text?.text;
      const draftToClear = action === "save_and_approve"
        ? text
        : action === "approve" && draftText?.trim() === span.text.trim() ? draftText : undefined;
      command.mutate({ span, action, text, draftToClear, idempotencyKey: key, playback: report, note });
    },
    [command, localDrafts.drafts, playback]
  );

  const comment = useMutation({
    mutationFn: async (input: { span: SpanView; body: string }) =>
      fetchJson(buildCorrectionSpanCommentsUrl(catalogId, hash, input.span.id), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          revisionId: input.span.revisionId,
          body: input.body,
        }),
      }),
    onSuccess: async (_result, variables) => {
      localDrafts.clearComment(variables.span.id, variables.body);
      if (selectedIdRef.current === variables.span.id) {
        setCommentBody((current) => current === variables.body ? "" : current);
      }
      await refresh();
    },
    onError: (error) =>
      toast({
        description: error instanceof Error ? error.message : String(error),
        variant: "destructive",
      }),
  });

  // Setting or clearing an audio problem. The write lives here, not in the
  // panel, so that closing the panel or visiting another span does not lose
  // sight of it: until it is stored and the list refreshed, the flags on
  // screen are stale and the submission waits.
  const flagToggle = useMutation({
    mutationFn: async (input: FlagToggle & { spanId: string }) =>
      fetchJson(`${buildCorrectionSpanUrl(catalogId, hash, input.spanId)}/flags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: input.kind,
          action: input.set ? "SET" : "CLEAR",
          languageCode: input.kind === "OTHER_LANGUAGE" && input.set ? input.languageCode : null,
          idempotencyKey: crypto.randomUUID(),
        }),
      }),
    onSuccess: () => refresh(),
    onError: (error) =>
      toast({
        description: error instanceof Error ? error.message : String(error),
        variant: "destructive",
      }),
  });
  const flagPending = flagToggle.isPending;

  const isEdited = selected ? draft.trim() !== selected.text.trim() : false;
  // A span that does not want this person (done, approved by them, or
  // waiting for an answer to their objection) offers "Continue" instead of
  // an approval nobody needs. A disputed span wants the people who approved
  // it earlier too: approving again answers the objection. Until the strip
  // has loaded, every span counts as waiting.
  const waitsForMe = selected ? !stripSpans || waitingIds.has(selected.id) : false;
  const primary: "approve" | "saveAndApprove" | "clearAndApprove" | "confirmEmpty" | "continue" =
    isEdited
      ? draft.trim() === "" ? "clearAndApprove" : "saveAndApprove"
      : !waitsForMe
        ? "continue"
        : draft.trim() === "" ? "confirmEmpty" : "approve";
  const needsListening = mustListen && primary !== "continue";
  // The audio problem panel is open on a span without a flag only because
  // this person opened it. Submitting then would record no problem at all,
  // so the problem is named first, or the panel closed.
  const needsFlagChoice =
    flagsOpen && primary !== "continue" && (selected?.flags ?? []).length === 0;

  // An approval made without listening is stored, but training leaves it out
  // (ADR 0012), and the person would only learn that at export time. The
  // editor asks for the listening first; disapproving and withdrawing do not
  // need it.
  // Why the main button is greyed out, for whoever points at it.
  const blockedReason = [
    needsListening
      ? t("listenBeforeApprove", { percent: Math.round(MIN_HEARD_FRACTION_FOR_TRAINING * 100) })
      : null,
    needsFlagChoice ? t("flagAudioChoose") : null,
  ].filter(Boolean).join(" ") || undefined;

  const runPrimary = useCallback(() => {
    if (!selected || command.isPending || comment.isPending || flagPending) return;
    if (primary === "continue") {
      void advance({ spanId: selected.id, ordinal: selected.ordinal });
      return;
    }
    if (mustListen) {
      // Reached from Ctrl+Enter while the button is disabled: say why.
      toast({
        description: t("listenBeforeApprove", {
          percent: Math.round(MIN_HEARD_FRACTION_FOR_TRAINING * 100),
        }),
      });
      return;
    }
    if (needsFlagChoice) {
      toast({ description: t("flagAudioChoose") });
      return;
    }
    // A note written beside the text goes with the submission: nobody
    // should have to send it separately.
    const note = commentBody.trim() ? commentBody : undefined;
    if (isEdited) issue(selected, "save_and_approve", draft, note);
    else issue(selected, "approve", undefined, note);
  }, [selected, command.isPending, comment.isPending, flagPending, primary, advance, mustListen, needsFlagChoice, isEdited, draft, issue, toast, t, commentBody]);

  // Disapproving: the note goes first, so the others see the reason together
  // with the objection.
  const disapprove = useCallback(async () => {
    if (!selected || command.isPending) return;
    const body = commentBody.trim();
    if (body) {
      try {
        await comment.mutateAsync({ span: selected, body: commentBody });
      } catch {
        return;
      }
    }
    issue(selected, "disapprove");
  }, [selected, command.isPending, commentBody, comment, issue]);

  // Back to the stored text, for a draft this person no longer wants, on
  // screen or just restored. A comment being written stays.
  const discardDraft = useCallback(() => {
    if (!selected) return;
    localDrafts.setText(selected.id, undefined);
    setDraft(selected.text);
    setConflict(false);
    setDraftFor((current) =>
      current && current.spanId === selected.id
        ? { ...current, revisionId: selected.revisionId, baseText: selected.text }
        : current
    );
  }, [selected, localDrafts]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        runPrimary();
      }
    },
    [runPrimary]
  );

  // Listening shortcuts use Alt with the physical key, so they work from the
  // text box and do not type the characters Option produces on a Mac. They
  // listen on the document, so they work from anywhere on the page, in the
  // capture phase, so the player's own document listener sees them handled.
  const handleShortcut = useCallback(
    (event: KeyboardEvent) => {
      if (!selected || !event.altKey || event.metaKey || event.ctrlKey) return;
      const actions: Record<string, () => void> = openGap ? {
        KeyP: () => toggleGapPlayback(openGap),
        KeyB: () => gapBack(openGap),
        KeyS: () => cycleRate(),
      } : {
        KeyP: () => toggleSpanPlayback(selected),
        KeyR: () => playRegion(selected, "current"),
        ArrowLeft: () => playRegion(selected, "previous"),
        ArrowRight: () => playRegion(selected, "next"),
        KeyB: () => playBack(selected),
        KeyS: () => cycleRate(),
      };
      const action = actions[event.code];
      if (!action) return;
      event.preventDefault();
      action();
    },
    [selected, openGap, toggleSpanPlayback, playRegion, playBack, toggleGapPlayback, gapBack, cycleRate]
  );
  const shortcutRef = useRef(handleShortcut);
  useEffect(() => {
    shortcutRef.current = handleShortcut;
  }, [handleShortcut]);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcutRef.current(event);
    document.addEventListener("keydown", listener, true);
    return () => document.removeEventListener("keydown", listener, true);
  }, []);

  useEffect(() => {
    selectedIdRef.current = selected?.id ?? null;
    // Also on coming back from a stretch to the segment underneath, whose
    // text box was unmounted meanwhile.
    if (openGapStart === null) textareaRef.current?.focus();
  }, [selected?.id, openGapStart]);

  // Opened from the bar, the stretch may lie far from where the list is, or
  // on a page that is not loaded: the list goes to the segment after it (the
  // last one for a stretch at the end), as it does for a segment.
  const jumpToGap = useCallback(
    (gap: GapView) => {
      openGapRow(gap);
      const next =
        stripSpans?.find((span) => Math.abs(span.startSeconds - gap.endSeconds) < 1 / 16000) ?? stripSpans?.at(-1);
      if (!next || spans.some((span) => span.id === next.spanId)) return;
      playback.interrupt();
      setAnchor({ offset: pageOffsetOf(next.ordinal) });
      setSelectedSpanId(next.spanId);
    },
    [openGapRow, stripSpans, spans, playback]
  );
  // The open stretch's row comes into view when the stretch opens, and once
  // its page has loaded; not on every refresh of the list after that.
  const openGapListed =
    openGap !== null &&
    (spans.some((span) => Math.abs(span.startSeconds - openGap.endSeconds) < 1 / 16000) ||
      (!spansQuery.hasNextPage && spans.length > 0 && openGap.startSeconds >= spans[spans.length - 1].endSeconds - 1 / 16000));
  useEffect(() => {
    if (openGapListed && listRef.current && openGapRowRef.current) {
      revealInList(listRef.current, openGapRowRef.current);
    }
  }, [openGapListed, openGapStart]);

  // The stretch after the last segment, shown once the list reaches the end.
  const lastSpan = spans.at(-1);
  const lastGap = gaps.at(-1);
  const trailingGap =
    lastSpan && lastGap && lastGap.startSeconds >= lastSpan.endSeconds - 1 / 16000 ? lastGap : undefined;

  const previousSpan = selected ? spans.find((span) => span.ordinal === selected.ordinal - 1) : undefined;
  // A span the model wrote nothing for: speech it dropped, or nothing at all.
  const emptyMachineSpan = Boolean(
    selected && selected.originalText === "" && (selected.machineWords ?? []).length === 0
  );

  const myDecision = selected
    ? selected.approverIds.includes(userId)
      ? "approved"
      : selected.disapproverIds.includes(userId)
        ? "disapproved"
        : null
    : null;

  // Disapproving is the second person's "no": somebody else has approved
  // the text and it still needs another approval. Untouched machine text is
  // corrected or flagged instead, and a done span changes only by an edit,
  // which starts its approvals again.
  const canDisapprove = Boolean(
    selected &&
      selected.state === "needs_second_approval" &&
      !selected.approverIds.includes(userId)
  );

  // The disapproval's own controls show once it was asked for, or a note
  // already written on such a span came back with it.
  const disapproving = canDisapprove && (noteOpen || commentBody.trim() !== "");
  const noteRef = useRef<HTMLTextAreaElement>(null);

  // Who objects to the text on screen, and what they wrote about it, so a
  // disputed span explains itself above the editor.
  const history = historyQuery.data?.spanId === selected?.id ? historyQuery.data?.history : undefined;
  const objection = useMemo(() => {
    if (!selected || selected.disapproverIds.length === 0 || !history) return null;
    const others = selected.disapproverIds.filter((id) => id !== userId);
    const names = others.map(
      (id) => [...history].reverse().find((entry) => entry.userId === id)?.actorName ?? t("unknownActor")
    );
    const notes = history
      .filter(
        (entry) =>
          entry.kind === "comment" &&
          entry.revisionId === selected.revisionId &&
          entry.userId !== null &&
          others.includes(entry.userId) &&
          entry.body
      )
      .map((entry) => entry.body as string);
    return { mine: selected.disapproverIds.includes(userId), names, notes };
  }, [selected, history, userId, t]);

  // The others on the segment on screen; those editing it are the ones a
  // save here would collide with, so the note names them alone.
  const othersHere = selected ? presentBySpan.get(selected.id) ?? [] : [];
  const othersEditing = othersHere.some((person) => person.editing);
  const othersNamed = othersHere
    .filter((person) => person.editing || !othersEditing)
    .map((person) => person.name ?? t("unknownActor"));

  const shareSegment = async () => {
    if (!selected) return;
    const href = new URL(buildCorrectionPagePath(catalogId, hash, selected.id), window.location.origin).href;
    try {
      if (await shareOrCopyLink(href) === "copied") toast({ description: t("segmentLinkCopied") });
    } catch {
      toast({ description: t("segmentLinkCopyFailed"), variant: "destructive" });
    }
  };

  // A link whose page did not load: the segment is not in this workspace,
  // or the request failed. Either way the person can carry on without it.
  if ("segment" in anchor && spansQuery.isError && !spansQuery.data) {
    const missing = spansQuery.error instanceof ApiError
      && (spansQuery.error.payload as { code?: unknown } | undefined)?.code === "SPAN_NOT_FOUND";
    const continueWithoutLink = () => {
      dropSegmentLink();
      setSelectedSpanId(resume?.spanId ?? null);
      setAnchor({ offset: resume ? pageOffsetOf(resume.ordinal) : 0 });
    };
    return (
      <div className="rounded-lg border bg-muted/50 p-4" role="alert">
        <p className="text-sm">{t(missing ? "segmentLinkMissing" : "segmentLinkLoadFailed")}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {!missing && (
            <Button variant="outline" onClick={() => spansQuery.refetch()} data-native-space>
              {t("segmentLinkRetry")}
            </Button>
          )}
          <Button variant="outline" onClick={continueWithoutLink} data-native-space>
            {t("segmentLinkResume")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
      <div className="lg:col-span-2">
        <CorrectionStrip
          spans={stripQuery.data?.spans ?? []}
          selectedOrdinal={openGap ? null : (selected?.ordinal ?? null)}
          gaps={gaps}
          openGapStartSample={openGap?.startSample ?? null}
          onJumpGap={jumpToGap}
          present={present}
          onJump={(span: StripSpan) => jumpTo(span)}
        />
      </div>
      <aside ref={listRef} className="max-h-[70vh] space-y-1 overflow-y-auto rounded-lg border p-2">
        {stripSpans && (
          <p
            className="sticky top-0 z-10 -mx-2 -mt-2 mb-1 border-b bg-background p-2 text-sm font-medium"
            data-testid="correction-waiting-count"
          >
            {waitingIds.size > 0 ? t("waitingForYou", { count: waitingIds.size }) : t("nothingLeft")}
            {gapStanding.total > 0 && (
              <span className="block text-xs font-normal text-muted-foreground" data-testid="correction-gap-progress">
                {t("gaps.progress", { marked: gapStanding.marked, total: gapStanding.total })}
                {gapStanding.missing > 0 && <> · {t("gaps.missingCount", { count: gapStanding.missing })}</>}
              </span>
            )}
          </p>
        )}
        {spansQuery.hasPreviousPage && (
          <Button
            variant="ghost"
            size="sm"
            className="w-full"
            disabled={spansQuery.isFetchingPreviousPage}
            onClick={() => spansQuery.fetchPreviousPage()}
          >
            {t("loadEarlier")}
          </Button>
        )}
        {spans.map((span) => {
          const gapBefore = gapEndingAt(gaps, span.startSeconds);
          return (
          <Fragment key={span.id}>
          {gapBefore && (
            <CorrectionGapRow
              gap={gapBefore}
              open={openGap?.startSample === gapBefore.startSample}
              onOpen={() => openGapRow(gapBefore)}
              rowRef={openGap?.startSample === gapBefore.startSample ? openGapRowRef : undefined}
            />
          )}
          <button
            ref={span.id === selected?.id ? selectedListItemRef : undefined}
            type="button"
            onClick={() => selectSpan(span)}
            // What still waits for this person stands out in the list.
            className={`w-full rounded-md border-l-4 px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted ${
              span.id === selected?.id && !openGap ? "bg-muted" : ""
            } ${waitingIds.has(span.id) ? "border-primary" : "border-transparent"}`}
            data-waiting={waitingIds.has(span.id) || undefined}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-muted-foreground">
                {formatClock(span.startSeconds)}
              </span>
              {(presentBySpan.get(span.id) ?? []).map((person) => (
                <PersonChip key={person.userId} name={person.name} editing={person.editing} />
              ))}
              {span.approverIds.includes(userId) && (
                <span className="ml-auto flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground">
                  <Check className="h-3 w-3" aria-hidden="true" />
                  {t("youApproved")}
                </span>
              )}
              {(span.id !== selected?.id || openGap) &&
                (localDrafts.drafts[span.id]?.text || localDrafts.drafts[span.id]?.comment) && (
                <Badge variant="outline" className="shrink-0 border-amber-500/60 text-[10px]">
                  {t("unsavedDraft")}
                </Badge>
              )}
              <Badge variant={stateVariant(span.state)} className="shrink-0 text-[10px]">
                {t(
                  span.state === "done"
                    ? "stateDone"
                    : span.state === "needs_attention"
                      ? "stateNeedsAttention"
                      : span.state === "needs_second_approval"
                        ? "stateNeedsSecondApproval"
                        : "stateNotReviewed"
                )}
              </Badge>
            </span>
            <span className={`mt-0.5 line-clamp-2 block text-muted-foreground ${span.text ? "" : "italic"}`}>
              {span.text || t("noText")}
            </span>
          </button>
          </Fragment>
          );
        })}
        {!spansQuery.hasNextPage && trailingGap && (
          <CorrectionGapRow
            gap={trailingGap}
            open={openGap?.startSample === trailingGap.startSample}
            onOpen={() => openGapRow(trailingGap)}
            rowRef={openGap?.startSample === trailingGap.startSample ? openGapRowRef : undefined}
          />
        )}
        {spansQuery.hasNextPage && (
          <Button
            variant="ghost"
            size="sm"
            className="w-full"
            disabled={spansQuery.isFetchingNextPage}
            onClick={() => spansQuery.fetchNextPage()}
          >
            {t("loadLater")}
          </Button>
        )}
      </aside>

      <section className="space-y-4">
        {openGap && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="correction-gap-header">
            <span>{t("gaps.title")}</span>
            <span className="font-mono">
              {formatClock(openGap.startSeconds)}–{formatClock(openGap.endSeconds)}
            </span>
          </div>
        )}
        {selected && !openGap && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span>
              {t("spanOf", {
                index: selected.ordinal + 1,
                total: workspace.spanCount,
              })}
            </span>
            <span className="font-mono">
              {formatClock(selected.startSeconds)}–{formatClock(selected.endSeconds)}
            </span>
            <Badge variant={stateVariant(selected.state)}>
              {t(
                selected.state === "done"
                  ? "stateDone"
                  : selected.state === "needs_attention"
                    ? "stateNeedsAttention"
                    : selected.state === "needs_second_approval"
                      ? "stateNeedsSecondApproval"
                      : "stateNotReviewed"
              )}
            </Badge>
            <div className="ml-auto flex items-center gap-2">
              <Button variant="outline" size="sm" className="gap-1.5" onClick={shareSegment} data-native-space>
                <Share2 className="h-4 w-4" aria-hidden="true" />
                {t("shareSegment")}
              </Button>
              <CorrectionGuideDialog body={guide} shortcuts={t("shortcutHint")} />
            </div>
          </div>
        )}
        <AudioPlayer
          ref={playerRef}
          src={buildAudioUrl(catalogId, hash, "archived", [])}
          catalogId={catalogId}
          seekTo={seekRequest?.time}
          seekKey={seekRequest?.key}
          playbackEnd={seekRequest?.end}
          autoPlayOnSeek={seekRequest?.autoPlay ?? false}
          playbackRate={rate}
          playbackRange={
            openGap
              ? { start: openGap.startSeconds, end: openGap.endSeconds }
              : selected ? { start: selected.startSeconds, end: selected.endSeconds } : { start: 0, end: 0 }
          }
          renderControls={(controls) => openGap ? (
            <CorrectionGapAudio
              key={`gap-${openGap.startSample}`}
              gap={openGap}
              controls={controls}
              playRequested={playRequested}
              onTogglePlay={() => toggleGapPlayback(openGap)}
              onBack={() => gapBack(openGap)}
              rate={rate}
              onCycleRate={cycleRate}
              subscribeTime={subscribeTime}
            />
          ) : selected ? (
            <CorrectionSpanAudio
              key={selected.id}
              controls={controls}
              span={selected}
              playRequested={playRequested}
              onTogglePlay={() => toggleSpanPlayback(selected)}
              subscribeTime={subscribeTime}
              readPlayingTime={readPlayingTime}
              rate={rate}
              onPlayRange={(start, end) => playRange(selected, start, end)}
              onRegion={(direction) => playRegion(selected, direction)}
              onBack={() => playBack(selected)}
              onCycleRate={cycleRate}
              hideSpeechWithoutTextHint={emptyMachineSpan}
            />
          ) : null}
          sleepTimerEnabled={false}
          onTimeUpdate={handlePlayerTime}
          onPlayingChange={handlePlayerPlaying}
          onPlayRequestChange={setPlayRequested}
          onSeek={handlePlayerSeek}
        />

        {openGap ? (
          <CorrectionGapPanel
            gap={openGap}
            pending={markGap.isPending}
            onMark={(kind) => markGap.mutate({ gap: openGap, kind })}
          />
        ) : selected ? (
          <>
            {previousSpan && previousSpan.text && (
              <p className="text-sm text-muted-foreground" data-testid="correction-previous-context">
                <span className="text-xs uppercase">{t("previousContext")}</span>{" "}
                …{previousSpan.text.slice(-160)}
              </p>
            )}

            {emptyMachineSpan && (
              <p className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm" data-testid="correction-empty-span">
                {t("emptySpan.hint")}
              </p>
            )}

            {conflict && (
              <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
                <p>{t("conflict")}</p>
                <p className="text-xs font-medium uppercase text-muted-foreground">
                  {t("currentText")}
                </p>
                <p data-testid="conflict-current-text">{selected.text}</p>
              </div>
            )}

            {objection && (
              <div className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm" data-testid="correction-objection">
                {objection.names.length > 0 && <p className="font-medium">{t("disapprovedBy", { names: objection.names.join(", ") })}</p>}
                {objection.notes.map((note, index) => (
                  <p key={index} className="whitespace-pre-wrap">„{note}“</p>
                ))}
                {objection.mine && <p>{t("disapprovedByYou")}</p>}
              </div>
            )}

            {othersHere.length > 0 && (
              <p
                className={`flex flex-wrap items-center gap-1.5 rounded-md border p-3 text-sm ${
                  othersEditing ? "border-amber-500/40 bg-amber-500/5" : "bg-muted/50"
                }`}
                role="status"
                data-testid="correction-presence-note"
              >
                {othersHere.map((person) => (
                  <PersonChip key={person.userId} name={person.name} editing={person.editing} />
                ))}
                {t(othersEditing ? "presence.editingNote" : "presence.hereNote", {
                  count: othersNamed.length,
                  names: othersNamed.join(", "),
                })}
              </p>
            )}

            <Textarea
              ref={textareaRef}
              value={draft}
              onChange={(event) => {
                const text = event.target.value;
                setDraft(text);
                localDrafts.setText(selected.id, text.trim() === selected.text.trim() ? undefined : {
                  text,
                  baseText: draftFor?.baseText ?? selected.text,
                  revisionId: selected.revisionId,
                });
              }}
              onKeyDown={handleKeyDown}
              rows={5}
              className="text-base leading-relaxed"
            />

            {selected.isEdited && (
              <details className="text-sm" data-testid="correction-machine-text">
                <summary className="cursor-pointer text-xs text-muted-foreground">{t("original")}</summary>
                <p className="mt-1 rounded-md bg-muted/40 p-2">{selected.originalText || t("noText")}</p>
              </details>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {/* A disabled button takes no pointer events, so the reason it is
                  greyed out hangs on a wrapper and shows on hover. */}
              <span className="inline-flex" title={blockedReason} data-testid="correction-approve-wrap">
                <Button
                  onClick={runPrimary}
                  disabled={command.isPending || comment.isPending || flagPending || needsListening || needsFlagChoice}
                  className="gap-2"
                  data-testid="correction-approve"
                  data-primary={primary}
                >
                  {primary === "continue" ? <ArrowRight className="h-4 w-4" /> : <Check className="h-4 w-4" />}
                  {primary === "confirmEmpty" ? t("emptySpan.confirm") : t(primary)}
                </Button>
              </span>
              <Button
                // Looks pressed while its panel is open, so it is plain that a
                // problem is being reported and one has to be chosen.
                variant={flagsOpen ? "secondary" : "outline"}
                className="gap-2"
                aria-expanded={flagsOpen}
                aria-controls="correction-flags-panel"
                onClick={() => setFlagsOpen((open) => !open)}
                data-testid="correction-flags-toggle"
              >
                <Flag className="h-4 w-4" />
                {t("flagAudio")}
              </Button>
              {canDisapprove && (
                <Button
                  variant="outline"
                  className="gap-2"
                  aria-expanded={noteOpen || commentBody.trim() !== ""}
                  aria-controls="correction-note"
                  onClick={() => {
                    // The note box is always there; disapproving takes the
                    // cursor to it and shows the confirmation under it.
                    if (!noteOpen) noteRef.current?.focus();
                    setNoteOpen((open) => !open);
                  }}
                  data-testid="correction-disapprove-open"
                >
                  <ThumbsDown className="h-4 w-4" />
                  {t("disapprove")}
                </Button>
              )}
              {isEdited && (
                <Button
                  variant="outline"
                  disabled={command.isPending}
                  onClick={discardDraft}
                  data-testid="correction-discard-draft"
                >
                  {t("discardDraft")}
                </Button>
              )}
              {myDecision && (
                <Button
                  variant="outline"
                  // A note being sent on its own must not go a second time.
                  disabled={command.isPending || comment.isPending}
                  // Like every action that records something, it takes a
                  // written note along.
                  onClick={() => issue(selected, "withdraw", undefined, commentBody.trim() ? commentBody : undefined)}
                  data-testid="correction-withdraw"
                >
                  {t("withdraw")}
                </Button>
              )}
            </div>

            <HeardMeter
              key={selected.id}
              span={selected}
              tracker={playback}
              subscribeTime={subscribeTime}
              mustListen={needsListening}
              playRequested={playRequested}
              onPlay={() => toggleSpanPlayback(selected)}
            />

            {flagsOpen && (
              <div id="correction-flags-panel" className="space-y-2 rounded-md border p-3">
                {/* One line: the question, or what is still missing to submit. */}
                {needsFlagChoice ? (
                  <p className="text-sm text-amber-700 dark:text-amber-500" data-testid="correction-flag-choose">
                    {t("flagAudioChoose")}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">{t("flagAudioHint")}</p>
                )}
                <CorrectionFlags
                  span={selected}
                  pendingKind={
                    flagPending && flagToggle.variables?.spanId === selected.id
                      ? flagToggle.variables.kind
                      : undefined
                  }
                  busy={flagPending}
                  onToggle={(input) => flagToggle.mutate({ ...input, spanId: selected.id })}
                />
              </div>
            )}

            {/* Every segment can be commented on, whatever else is done with
                it: the note box is always there. */}
            <div id="correction-note" className="space-y-2 rounded-md border p-3" data-testid="correction-note">
              <Textarea
                ref={noteRef}
                value={commentBody}
                onChange={(event) => {
                  setCommentBody(event.target.value);
                  localDrafts.setComment(selected.id, event.target.value);
                }}
                rows={2}
                // The note is extra. A disapproval asks for the reason, and
                // an audio problem invites the person's own words for it.
                placeholder={
                  disapproving ? t("commentPlaceholder") : flagsOpen ? t("noteAudioProblem") : t("noteOptional")
                }
              />
              <div className="flex flex-wrap items-center gap-2">
                {disapproving && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={command.isPending || comment.isPending || isEdited}
                    onClick={() => void disapprove()}
                    data-testid="correction-disapprove"
                  >
                    {t("disapproveConfirm")}
                  </Button>
                )}
                {/* The main button sends the note with the submission. Sending
                    it alone is offered once there is something to send. */}
                {commentBody.trim() !== "" && (
                  <Button
                    variant="outline"
                    size="sm"
                    // A submission under way sends this note itself.
                    disabled={comment.isPending || command.isPending}
                    onClick={() => comment.mutate({ span: selected, body: commentBody })}
                    data-testid="correction-send-note"
                  >
                    {t("sendNote")}
                  </Button>
                )}
              </div>
              {disapproving && (
                <p className="text-xs text-muted-foreground">
                  {isEdited ? t("disapproveEditedHint") : t("disapproveHint")}
                </p>
              )}
            </div>

            {history && history.length > 0 && (
              <details className="rounded-md border p-3" data-testid="correction-history">
                <summary className="cursor-pointer text-xs font-medium uppercase text-muted-foreground">
                  {t("historyCount", { count: history.length })}
                </summary>
                <ul className="mt-2 space-y-1 text-sm">
                  {history.map((entry, index) => (
                    <li key={`${entry.kind}-${index}`} className="text-muted-foreground">
                      <span className="font-mono text-xs">
                        {format.dateTime(new Date(entry.at), { dateStyle: "short", timeStyle: "short" })}
                      </span>{" "}
                      <span className="font-medium text-foreground">
                        {entry.actorName ?? (entry.kind === "revision" && entry.userId === null
                          ? t("machineTranscript")
                          : isCarriedOverActor(entry.userId)
                            ? t("carriedOverActor")
                            : t("unknownActor"))}
                      </span>{" "}
                      <span>· {t(`historyKind.${
                        entry.carriedOver
                          ? "carriedApprove"
                          : entry.kind === "decision" && entry.decision ? entry.decision : entry.kind
                      }`)}</span>
                      {entry.body ? ` · ${entry.body}` : ""}
                      {entry.kind === "revision" && entry.text !== undefined && (
                        <span className="block whitespace-pre-wrap pl-4 text-foreground">
                          {entry.text === "" ? t("emptyRevision") : entry.text}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        ) : null}
      </section>
    </div>
  );
}
