"use client";

// Stretches of the recording no segment covers (ADR 0017): a break, chatter,
// music, or speech the transcript left out. Each shows in the list where it
// falls. Opened, it plays in the surface's one player, and a person says what
// it is: nothing to transcribe, or speech that is missing.

import { useEffect, useState, type Ref } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Loader2, Pause, Play, RotateCcw, Volume2, VolumeX, Gauge } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { useToast } from "@/hooks/use-toast";
import { fetchJson } from "@/lib/api/fetch-json";
import { buildCorrectionGapsUrl } from "@/lib/api/recording-urls";
import { formatClock } from "@/lib/correction/format";
import type { AudioPlayerControls } from "@/components/player/audio-player-types";
import { SpanSeek, type TimeSubscription } from "./correction-span-audio";
import { gapListSchema, type GapMarkKind, type GapView } from "./correction-types";

// One array while the list loads, so what is built from it is built once.
const NO_GAPS: GapView[] = [];

/** The stretches of the open workspace, and a way to mark one. */
export function useCorrectionGaps(catalogId: string, hash: string, workspaceId: string) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const t = useTranslations("correction.gaps");
  const queryKey = ["correction-gaps", catalogId, hash, workspaceId];
  const query = useQuery({
    queryKey,
    queryFn: async () => fetchJson(buildCorrectionGapsUrl(catalogId, hash), { schema: gapListSchema }),
  });
  const mark = useMutation({
    mutationFn: async (input: { gap: GapView; kind: GapMarkKind | null }) =>
      fetchJson(buildCorrectionGapsUrl(catalogId, hash), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          startSample: input.gap.startSample,
          kind: input.kind,
          idempotencyKey: crypto.randomUUID(),
        }),
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
    // The server's reason, as for a flag: an archived or locked check says so.
    onError: (error) =>
      toast({
        variant: "destructive",
        description: error instanceof Error && error.message ? error.message : t("markFailed"),
      }),
  });
  return { gaps: query.data?.gaps ?? NO_GAPS, mark };
}

/** The stretch that ends where `startSeconds` begins, within a sample. */
export function gapEndingAt(gaps: readonly GapView[], startSeconds: number): GapView | undefined {
  return gaps.find((gap) => Math.abs(gap.endSeconds - startSeconds) < 1 / 16000);
}

/** How the stretches stand: how many have a mark, and how many miss speech. */
export function gapProgress(gaps: readonly GapView[]): { total: number; marked: number; missing: number } {
  return {
    total: gaps.length,
    marked: gaps.filter((gap) => gap.mark).length,
    missing: gaps.filter((gap) => gap.mark?.kind === "SPEECH_MISSING").length,
  };
}

function MarkBadge({ gap }: { gap: GapView }) {
  const t = useTranslations("correction.gaps");
  if (!gap.mark) return <Badge variant="outline" className="shrink-0 text-[10px]">{t("unmarked")}</Badge>;
  return (
    <Badge
      variant={gap.mark.kind === "SPEECH_MISSING" ? "destructive" : "secondary"}
      className="shrink-0 text-[10px]"
    >
      {t(gap.mark.kind)}
    </Badge>
  );
}

/** The stretch's place in the segment list. */
export function CorrectionGapRow({
  gap,
  open,
  onOpen,
  rowRef,
}: {
  gap: GapView;
  open: boolean;
  onOpen: () => void;
  /** The open row, so the list can bring it into view */
  rowRef?: Ref<HTMLButtonElement>;
}) {
  const t = useTranslations("correction.gaps");
  return (
    <button
      ref={rowRef}
      type="button"
      onClick={onOpen}
      className={`w-full rounded-md border border-dashed px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted ${
        open ? "bg-muted" : ""
      }`}
      data-testid="correction-gap-row"
    >
      <span className="flex items-center justify-between gap-2">
        <span className="font-mono text-xs text-muted-foreground">{formatClock(gap.startSeconds)}</span>
        <MarkBadge gap={gap} />
      </span>
      <span className="mt-0.5 block italic text-muted-foreground">
        {t("row", { length: formatClock(gap.endSeconds - gap.startSeconds) })}
      </span>
    </button>
  );
}

/** Whether a stop at `time` lies inside the stretch, to go on from. */
function insideGap(gap: GapView, time: number | null): boolean {
  return time !== null && time > gap.startSeconds && time < gap.endSeconds;
}

/** The player's controls while a stretch is open. */
export function CorrectionGapAudio({
  gap,
  controls,
  playRequested,
  onTogglePlay,
  onBack,
  rate,
  onCycleRate,
  subscribeTime,
}: {
  gap: GapView;
  controls: AudioPlayerControls;
  playRequested: boolean;
  onTogglePlay: () => void;
  onBack: () => void;
  rate: number;
  onCycleRate: () => void;
  subscribeTime: TimeSubscription;
}) {
  const t = useTranslations("correction.gaps");
  const tAudio = useTranslations("correction.audio");
  // Only whether a stop is part-way through, not every time update, reaches
  // this level.
  const [resumable, setResumable] = useState(false);
  useEffect(() => subscribeTime((time) => setResumable(insideGap(gap, time))), [subscribeTime, gap]);
  const rateLabel = rate === 1 ? "1×" : `${rate.toLocaleString()}×`;
  const status = controls.isReconnecting ? tAudio("reconnecting") : controls.isBuffering ? tAudio("loading") : null;

  return (
    <div className="space-y-2 rounded-md border border-dashed p-3" data-testid="correction-gap-audio" data-native-space>
      <div className="flex flex-wrap items-center gap-1">
        <Button size="sm" variant="outline" className="gap-1.5" onClick={onTogglePlay}>
          {controls.isBuffering || controls.isReconnecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
            : playRequested ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          {t(playRequested ? "pause" : resumable ? "resume" : "play")}
        </Button>
        <Button size="sm" variant="ghost" className="gap-1.5" onClick={onBack}>
          <RotateCcw className="h-3.5 w-3.5" />
          {tAudio("back")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="gap-1.5 tabular-nums"
          onClick={onCycleRate}
          aria-label={`${tAudio("rate")} ${rateLabel}`}
        >
          <Gauge className="h-3.5 w-3.5" />
          {rateLabel}
        </Button>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8"
            onClick={controls.toggleMute}
            aria-label={tAudio(controls.isMuted ? "unmute" : "mute")}
            title={tAudio(controls.isMuted ? "unmute" : "mute")}
          >
            {controls.isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
          </Button>
          <Slider
            value={[controls.isMuted ? 0 : controls.volume]}
            min={0}
            max={1}
            step={0.01}
            onValueChange={([value]) => controls.setVolume(value)}
            className="min-h-8 w-20"
            aria-label={tAudio("volume")}
          />
        </div>
      </div>
      <SpanSeek span={gap} subscribeTime={subscribeTime} onSeek={controls.seek} label={t("position")} />
      {controls.hasError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          <span>{tAudio("playbackFailed")}</span>
          <Button size="sm" variant="outline" onClick={controls.retry}>{tAudio("retry")}</Button>
        </div>
      ) : (
        <p role="status" className="min-h-4 text-xs text-muted-foreground">{status}</p>
      )}
    </div>
  );
}

/** What the open stretch is, said with one button. */
export function CorrectionGapPanel({
  gap,
  pending,
  onMark,
}: {
  gap: GapView;
  pending: boolean;
  onMark: (kind: GapMarkKind | null) => void;
}) {
  const t = useTranslations("correction.gaps");
  const choices: GapMarkKind[] = ["NOTHING_TO_TRANSCRIBE", "SPEECH_MISSING"];
  return (
    <div className="space-y-3" data-testid="correction-gap-panel">
      <p className="text-sm text-muted-foreground">{t("hint")}</p>
      {gap.mark && (
        <p className="text-sm" data-testid="correction-gap-mark">
          {gap.mark.name
            ? t("markedBy", { mark: t(gap.mark.kind), name: gap.mark.name })
            : t("marked", { mark: t(gap.mark.kind) })}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {choices.map((kind) => {
          const current = gap.mark?.kind === kind;
          return (
            <Button
              key={kind}
              variant={current ? "default" : "outline"}
              aria-pressed={current}
              disabled={pending || current}
              onClick={() => onMark(kind)}
            >
              {t(kind)}
            </Button>
          );
        })}
        {gap.mark && (
          <Button variant="ghost" disabled={pending} onClick={() => onMark(null)}>
            {t("clear")}
          </Button>
        )}
      </div>
    </div>
  );
}
