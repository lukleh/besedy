"use client";

import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  BookmarkPlus,
  Loader2,
  Pause,
  Play,
  Redo2,
  Undo2,
  Volume2,
  VolumeX,
  WifiOff,
} from "lucide-react";
import { BufferIndicator } from "./buffer-indicator";
import { DownloadButton } from "@/components/offline/download-button";
import { SleepTimerButton } from "./sleep-timer-button";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { useMediaQuery } from "@/hooks/use-media-query";
import { usePlaybackTime } from "@/hooks/use-playback-time";
import type { PlaybackClock } from "@/lib/playback-clock";
import { formatAudioTime } from "./audio-player-utils";
import { useBufferInfo, type BufferInfoSource } from "./use-audio-buffer-diagnostics";

// Positions the progress bar tells apart. Its thumb and time label move once
// a second, or in finer steps when the recording is short enough for a
// second to be a visible jump; a 2.5-hour recording moves the thumb one
// pixel every 25 seconds or so. Arrow keys move one step, so a key press
// always lands on a position the bar can show.
const PROGRESS_STEPS = 1000;

function progressStep(duration: number): number {
  return duration > 0 ? Math.min(1, duration / PROGRESS_STEPS) : 1;
}

// The step a time falls in. The tolerance keeps a position the slider put on
// the grid (3 × 0.12 is 0.36000000000000004) in its own step.
export function toProgressStep(time: number, step: number): number {
  return Math.floor(time / step + 1e-9) * step;
}

interface AudioPlayerChromeProps {
  bufferInfo: BufferInfoSource;
  catalogId?: string;
  /** Playback position; only the progress bar reads it. */
  clock: PlaybackClock;
  downloadEventId?: number;
  duration: number;
  hash: string | null;
  isBuffering: boolean;
  /** True once the recording is fully downloaded and served from cache. */
  isDownloaded: boolean;
  isMuted: boolean;
  isPlaying: boolean;
  isReconnecting: boolean;
  markers?: readonly number[];
  onBookmark?: () => void;
  onSeek: (value: number[]) => void;
  onSkipBackward: () => void;
  onSkipForward: () => void;
  listenerRate: number;
  onRateChange?: (rate: number) => void;
  onToggleDebug: () => void;
  onToggleMute: () => void;
  onTogglePlay: () => void;
  onVolumeChange: (value: number[]) => void;
  showDebug: boolean;
  sleepTimerEnabled?: boolean;
  volume: number;
}

export function AudioPlayerChrome({
  bufferInfo,
  catalogId,
  clock,
  downloadEventId,
  duration,
  hash,
  isBuffering,
  isDownloaded,
  isMuted,
  isPlaying,
  isReconnecting,
  markers,
  onBookmark,
  onSeek,
  onSkipBackward,
  onSkipForward,
  listenerRate,
  onRateChange,
  onToggleDebug,
  onToggleMute,
  onTogglePlay,
  onVolumeChange,
  showDebug,
  sleepTimerEnabled = true,
  volume,
}: AudioPlayerChromeProps) {
  const t = useTranslations("player");
  // Observe the original slot, which keeps its height when the buttons move.
  // Watching the moving buttons themselves would toggle the bar on every frame.
  const slot = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (!slot.current || typeof IntersectionObserver === "undefined") return;
    const header = document.querySelector("[data-app-header]");
    const top = header?.getBoundingClientRect().bottom ?? 0;
    const observer = new IntersectionObserver(([entry]) => {
      setCompact(!entry.isIntersecting && entry.boundingClientRect.bottom <= top);
    }, { rootMargin: `-${top}px 0px 0px` });
    observer.observe(slot.current);
    return () => observer.disconnect();
  }, []);

  // The desktop row and the phone grid each have a slot for the indicator and
  // CSS hides one of them; only the visible one is rendered, since it updates
  // while playback runs.
  const wideLayout = useMediaQuery("(min-width: 40rem)");
  const bufferIndicator = (
    <LiveBufferIndicator
      source={bufferInfo}
      onToggleDebug={onToggleDebug}
      showDebug={showDebug}
      isBuffering={isBuffering}
      isReconnecting={isReconnecting}
      isCached={isDownloaded}
    />
  );
  const downloadControl =
    hash && catalogId ? (
      downloadEventId !== undefined ? (
        <DownloadButton
          catalogId={catalogId}
          eventId={downloadEventId}
          hash={hash}
          size="player"
        />
      ) : (
        <DownloadButton catalogId={catalogId} hash={hash} size="player" />
      )
    ) : null;
  const bookmarkControl = onBookmark ? (
    <Button
      variant="ghost"
      size="icon"
      onClick={onBookmark}
      title={t("bookmark")}
      aria-label={t("bookmark")}
      className="h-12 w-12"
      data-testid="audio-bookmark"
    >
      <BookmarkPlus className="size-6" />
    </Button>
  ) : null;

  return (
    <>
      <PlayerTimeline
        clock={clock}
        duration={duration}
        markers={markers}
        onSeek={onSeek}
        listenerRate={listenerRate}
        onRateChange={onRateChange}
      />

      <div className="flex flex-col items-center gap-2 sm:gap-0">
        <div className="relative flex w-full items-center justify-center gap-2 sm:gap-4">
          <div className="absolute left-0 hidden items-center gap-1 sm:flex">
            {downloadControl}
            {wideLayout && bufferIndicator}
            {bookmarkControl}
          </div>

          <div ref={slot} className="h-[4.25rem] sm:h-14">
            <div
              data-compact-player={compact || undefined}
              className={compact
                ? "fixed inset-x-0 top-[calc(3.5rem+env(safe-area-inset-top))] z-40 flex items-center justify-center gap-4 border-y bg-background py-1 shadow-sm [&>button]:size-11 [&_svg]:size-5"
                : "flex items-center gap-3 sm:gap-4"}
            >
              <Button
                variant="outline"
                size="icon"
                onClick={onSkipBackward}
                title={t("skipBack")}
                aria-label={t("skipBack")}
                className="flex h-[4.25rem] w-[4.25rem] flex-col gap-0 rounded-full border-2 border-foreground/70 py-1 active:scale-90 active:bg-foreground active:text-background sm:h-14 sm:w-14"
                data-testid="audio-skip-backward"
              >
                <Undo2 className="size-6 sm:size-5" />
                <span className="text-[10px] font-semibold leading-none sm:text-[9px]">10s</span>
              </Button>
              <Button
                variant="default"
                size="icon"
                onClick={onTogglePlay}
                disabled={isReconnecting}
                title={isReconnecting ? t("reconnecting") : isPlaying ? t("pause") : t("play")}
                aria-label={isReconnecting ? t("reconnecting") : isPlaying ? t("pause") : t("play")}
                className="h-[4.25rem] w-[4.25rem] rounded-full sm:h-14 sm:w-14"
                data-testid="audio-play-button"
              >
                {isReconnecting ? (
                  <WifiOff className="size-7 animate-pulse sm:size-6" />
                ) : isBuffering ? (
                  <Loader2 className="size-7 animate-spin sm:size-6" />
                ) : isPlaying ? (
                  <Pause className="size-7 sm:size-6" />
                ) : (
                  <Play className="size-7 sm:size-6" />
                )}
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={onSkipForward}
                title={t("skipForward")}
                aria-label={t("skipForward")}
                className="flex h-[4.25rem] w-[4.25rem] flex-col gap-0 rounded-full border-2 border-foreground/70 py-1 active:scale-90 active:bg-foreground active:text-background sm:h-14 sm:w-14"
                data-testid="audio-skip-forward"
              >
                <Redo2 className="size-6 sm:size-5" />
                <span className="text-[10px] font-semibold leading-none sm:text-[9px]">10s</span>
              </Button>
            </div>
          </div>

          <div className="absolute right-0 hidden items-center justify-end gap-2 sm:flex">
            {sleepTimerEnabled && <SleepTimerButton />}
            <Button
              variant="ghost"
              size="icon"
              onClick={onToggleMute}
              title={isMuted ? t("unmute") : t("mute")}
              aria-label={isMuted ? t("unmute") : t("mute")}
              className="h-14 w-14"
            >
              {isMuted ? (
                <VolumeX className="size-7 sm:size-6" />
              ) : (
                <Volume2 className="size-7 sm:size-6" />
              )}
            </Button>
            <Slider
              value={[isMuted ? 0 : volume]}
              max={1}
              step={0.01}
              onValueChange={onVolumeChange}
              className="hidden w-24 md:flex"
              aria-label={t("volume")}
            />
          </div>
        </div>

        <div className="relative flex w-full justify-center sm:hidden">
          <div
            className={`grid max-w-full items-center justify-items-center gap-1 ${
              bookmarkControl && sleepTimerEnabled
                ? "w-[18rem] grid-cols-5"
                : bookmarkControl || sleepTimerEnabled
                  ? "w-[14.25rem] grid-cols-4"
                  : "w-[10.5rem] grid-cols-3"
            }`}
          >
            <div className="flex h-12 items-center justify-center">
              {downloadControl}
            </div>
            <div className="flex h-12 items-center justify-center">
              {!wideLayout && bufferIndicator}
            </div>
            {bookmarkControl}
            <Button
              variant="ghost"
              size="icon"
              onClick={onToggleMute}
              title={isMuted ? t("unmute") : t("mute")}
              aria-label={isMuted ? t("unmute") : t("mute")}
              className="h-12 w-12"
            >
              {isMuted ? (
                <VolumeX className="size-6" />
              ) : (
                <Volume2 className="size-6" />
              )}
            </Button>
            {sleepTimerEnabled && <SleepTimerButton />}
          </div>
        </div>
      </div>

      <div className="mt-2 hidden items-center sm:flex">
        <div className="hidden flex-1 text-center text-xs text-muted-foreground sm:block">
          {onBookmark ? `${t("keyboardHints")} · ${t("keyboardHintBookmark")}` : t("keyboardHints")}
        </div>
      </div>
    </>
  );
}

// The progress bar and its time labels: the only part of the player that
// follows playback.
function PlayerTimeline({
  clock,
  duration,
  markers,
  onSeek,
  listenerRate,
  onRateChange,
}: {
  clock: PlaybackClock;
  duration: number;
  markers?: readonly number[];
  onSeek: (value: number[]) => void;
  listenerRate: number;
  onRateChange?: (rate: number) => void;
}) {
  const t = useTranslations("player");
  const locale = useLocale();
  const step = progressStep(duration);
  const toStep = useCallback((time: number) => toProgressStep(time, step), [step]);
  const currentTime = usePlaybackTime(clock, toStep);
  // While the thumb is being dragged, show where it is without seeking: every
  // seek cancels the in-flight audio request, and a burst of them can leave
  // the media element stuck mid-seek. The seek happens once, on commit.
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  // Key presses commit before they change the value, so a preview set for
  // them would outlive the seek and freeze the thumb; only drags preview.
  const draggingRef = useRef(false);
  const shownTime = scrubTime ?? currentTime;

  return (
    <div className="relative mb-2">
      <Slider
        // Until the duration is known the thumb stays at the start, but a
        // drag still has to register as a change for it to commit a seek.
        value={[duration > 0 ? shownTime : (scrubTime ?? 0)]}
        max={duration || 100}
        step={step}
        onValueChange={([value]) => {
          if (draggingRef.current) setScrubTime(value);
        }}
        onValueCommit={(value) => {
          setScrubTime(null);
          onSeek(value);
        }}
        onPointerDown={() => {
          draggingRef.current = true;
        }}
        // A drag that ends where it started, or is cancelled, commits
        // nothing; stop previewing either way.
        onPointerUp={() => {
          draggingRef.current = false;
          setScrubTime(null);
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
          setScrubTime(null);
        }}
        className="min-h-11 cursor-pointer [&_[data-slot=slider-thumb]]:size-6"
        aria-label={t("progress")}
      />
      {duration > 0 &&
        markers?.map((position, index) => (
          <span
            key={index}
            aria-hidden="true"
            data-testid="audio-progress-marker"
            className="pointer-events-none absolute top-[1.375rem] h-3 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-amber-500"
            style={{ left: `${(Math.min(position, duration) / duration) * 100}%` }}
          />
        ))}
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{formatAudioTime(shownTime)}</span>
        {onRateChange && (
          <select
            className="h-9 cursor-pointer rounded-md border bg-background px-2 text-sm font-medium text-foreground"
            aria-label={t("speed")}
            title={t("speed")}
            value={listenerRate}
            onChange={(event) => onRateChange(Number(event.target.value))}
          >
            {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((rate) => (
              <option key={rate} value={rate}>{rate.toLocaleString(locale)}×</option>
            ))}
          </select>
        )}
        <span>{formatAudioTime(duration)}</span>
      </div>
    </div>
  );
}

function LiveBufferIndicator({
  source,
  ...props
}: { source: BufferInfoSource } & Omit<
  ComponentProps<typeof BufferIndicator>,
  "bufferAhead" | "peakBuffer" | "networkState"
>) {
  const { bufferAhead, peakBuffer, networkState } = useBufferInfo(source);
  return (
    <BufferIndicator
      bufferAhead={bufferAhead}
      peakBuffer={peakBuffer}
      networkState={networkState}
      {...props}
    />
  );
}
