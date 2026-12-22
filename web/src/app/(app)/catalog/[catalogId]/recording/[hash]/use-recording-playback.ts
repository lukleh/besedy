"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useSearchParams } from "next/navigation";
import { useAudioPlayback } from "@/contexts/audio-playback-context";
import { useSession } from "@/contexts/session-context";
import { useDownloadRecord } from "@/hooks/use-downloads";
import { fetchJson, isNetworkFailure } from "@/lib/api/fetch-json";
import { getPendingPlaybackProgress } from "@/lib/offline/downloads-db";
import { buildPlaybackProgressUrl } from "@/lib/api/recording-urls";
import {
  flushPendingPlaybackProgress,
  queuePlaybackProgress,
} from "@/lib/offline/playback-progress-sync";
import {
  getSavedPlaybackPosition,
  isPlaybackCompleted,
  markPlaybackCompleted,
  savePlaybackPosition,
} from "@/lib/playback-position";
import { isAtPlaybackEnd } from "@/lib/playback-progress";
import { PLAY_PARAM } from "@/lib/navigation/back-to";
import { createPlaybackClock } from "@/lib/playback-clock";
import type { AudioPlayerHandle } from "@/components/player/audio-player-types";

export interface RecordingSeekRequest {
  time: number;
  end?: number;
  /** Start playing at `time`; without it, paused audio stays paused. */
  autoPlay?: boolean;
  key: number;
}

interface RemotePlaybackProgressResponse {
  progress: null | {
    positionSec: number;
    durationSec: number | null;
    completed: boolean;
  };
}

interface PlaybackPersistOptions {
  completed?: boolean;
  keepalive?: boolean;
  /** Save in this browser only; the server and the offline queue keep their cadence. */
  localOnly?: boolean;
  positionSec?: number;
  durationSec?: number;
}

// How often uninterrupted playback saves its position: in this browser, and
// to the server. With the screen off each request wakes the cellular radio
// for seconds of tail time, often as the only network use (a downloaded
// recording), and hiding the page already flushed the position, so the
// server waits longer then.
const LOCAL_PLAYBACK_SAVE_INTERVAL_MS = 5_000;
const SERVER_SYNC_INTERVAL_MS = 15_000;
const HIDDEN_SERVER_SYNC_INTERVAL_MS = 60_000;

/** The position a followed link asks for, or null when it names none. */
function readPlaybackLink(
  searchParams: URLSearchParams
): Omit<RecordingSeekRequest, "key"> | null {
  const time = Number.parseFloat(searchParams.get("seek") ?? "");
  if (!Number.isFinite(time) || time < 0) return null;
  const end = Number.parseFloat(searchParams.get("end") ?? "");
  return {
    time,
    ...(Number.isFinite(end) && end > time ? { end } : {}),
    ...(searchParams.get(PLAY_PARAM) === "1" ? { autoPlay: true } : {}),
  };
}

/**
 * Drop a followed link's position from the address once the player is there,
 * so a reload resumes where the listener got to instead.
 */
function dropPlaybackLink() {
  const url = new URL(window.location.href);
  for (const name of ["seek", "end", PLAY_PARAM]) url.searchParams.delete(name);
  // Keep the current state: with any other, Next restores its router to this
  // page and drops a navigation that is still loading, such as a tap on Back.
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Owns playback persistence and seek restoration for a single recording view.
 */
export function useRecordingPlayback(catalogId: string, hash: string) {
  const searchParams = useSearchParams();
  const { setRecordingPlaying } = useAudioPlayback();
  const { session } = useSession();
  const downloadRecord = useDownloadRecord(catalogId, hash);
  // Keep the first known listener for this view. Reconnecting with another
  // account must not import a download owner's progress or restart the player.
  const owner = session?.user?.id ?? downloadRecord?.userId ?? null;
  const [progressOwnerId, setProgressOwnerId] = useState(owner);
  if (!progressOwnerId && owner) setProgressOwnerId(owner);
  const userId = session?.user?.id === progressOwnerId ? progressOwnerId : null;
  // Read once: the link leaves the address when its position is applied, and
  // the saved position must not be restored over it then.
  const [link] = useState(() => readPlaybackLink(searchParams));
  const linkInAddressRef = useRef(link !== null);
  // Looking at a linked passage is not listening to it. Until the listener
  // plays or seeks, their saved position stays.
  const linkUnplayedRef = useRef(link !== null);
  // Where a linked passage still has to stop. As in the player, a seek or
  // reaching it ends that.
  const linkEndRef = useRef(link?.end);
  const positionRestoredRef = useRef(false);
  const currentTimeRef = useRef(0);
  const isPlayingRef = useRef(false);
  const durationRef = useRef(0);
  const lastLocalSaveRef = useRef(0);
  const lastServerSyncRef = useRef(0);
  const localPositionAtMountRef = useRef<number | null>(null);
  const completedLocallyRef = useRef(false);
  const restorePendingRef = useRef(link === null);
  const restoreFailedRef = useRef(false);
  const remoteRestoreAppliedRef = useRef(false);
  const playbackSeekedRef = useRef(false);
  const saveQueuedRef = useRef(false);
  const lastRequestRef = useRef<{ signature: string; sentAt: number; keepalive: boolean } | null>(null);
  // The playback position lives in a clock rather than state, so time updates
  // re-render only what shows the time, not the whole page.
  // The clock reads the player's exact position for what follows single
  // words, through a handle the player fills in.
  const [{ clock, playerRef }] = useState(() => {
    const player: RefObject<AudioPlayerHandle | null> = { current: null };
    return {
      clock: createPlaybackClock(0, () => player.current?.getCurrentTime() ?? null),
      playerRef: player,
    };
  });
  const [isPlaying, setIsPlaying] = useState(false);
  const [seekRequest, setSeekRequest] = useState<RecordingSeekRequest | undefined>(undefined);

  // Durable offline progress: synchronised by the download-manager bridge on
  // the next successful connection.
  const queueOfflineProgress = useCallback(
    (options: { completed: boolean; positionSec: number; durationSec: number }) => {
      if (!progressOwnerId) return;
      void queuePlaybackProgress({
        userId: progressOwnerId,
        catalogId,
        hash,
        positionSec: options.positionSec,
        durationSec: options.durationSec > 0 ? options.durationSec : null,
        completed: options.completed,
      }).catch(() => {
        // Local storage still preserves resume state if IndexedDB is blocked.
      });
    },
    [catalogId, hash, progressOwnerId]
  );

  const sendPlaybackProgress = useCallback(
    (options: Required<Pick<PlaybackPersistOptions, "completed">> & {
      keepalive: boolean;
      positionSec: number;
      durationSec: number;
    }) => {
      const body = {
        positionSec: options.positionSec,
        durationSec: options.durationSec > 0 ? options.durationSec : null,
        completed: options.completed,
      };
      const signature = JSON.stringify(body);
      const now = Date.now();
      if (
        lastRequestRef.current?.signature === signature &&
        (!options.keepalive || lastRequestRef.current.keepalive) &&
        now - lastRequestRef.current.sentAt < 2_000
      ) {
        return;
      }
      const request = { signature, sentAt: now, keepalive: options.keepalive };
      lastRequestRef.current = request;

      if (!userId) {
        queueOfflineProgress(options);
        return;
      }
      lastServerSyncRef.current = now;
      // Once a failed save is queued, later ones replace it there. Sent
      // directly, they would be overwritten when the queue is flushed.
      if (saveQueuedRef.current) {
        queueOfflineProgress(options);
        return;
      }
      void fetchJson(buildPlaybackProgressUrl(catalogId, hash), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: signature,
        keepalive: options.keepalive,
      }).catch((error: unknown) => {
        // A failed earlier save must not undo a later seek.
        if (lastRequestRef.current === request && isNetworkFailure(error)) {
          saveQueuedRef.current = true;
          queueOfflineProgress(options);
        }
      });
    },
    [catalogId, hash, queueOfflineProgress, userId]
  );

  const persistCurrentPlaybackPosition = useCallback(
    (options: PlaybackPersistOptions = {}) => {
      if (linkUnplayedRef.current && options.positionSec === undefined) return;
      const positionSec = Math.max(
        0,
        options.positionSec ?? currentTimeRef.current
      );
      const durationSec = Math.max(
        0,
        options.durationSec ?? durationRef.current
      );
      if (positionSec <= 0 && !options.completed && options.positionSec === undefined) {
        return;
      }

      // Reaching the end also finishes playback when the ended event was
      // missed, e.g. a position restored from browser-only storage.
      if (
        options.completed ||
        (!completedLocallyRef.current && isAtPlaybackEnd(positionSec, durationSec))
      ) {
        completedLocallyRef.current = true;
        markPlaybackCompleted(progressOwnerId, hash);
        sendPlaybackProgress({
          completed: true,
          keepalive: options.keepalive ?? false,
          positionSec,
          durationSec,
        });
        return;
      }

      if (completedLocallyRef.current) return;

      savePlaybackPosition(progressOwnerId, hash, positionSec, { clearWhenZero: true });
      lastLocalSaveRef.current = Date.now();
      if (restorePendingRef.current || options.localOnly) return;
      if (restoreFailedRef.current) {
        // The server could not be reached for this view. Writing directly
        // could overwrite a further position from another device, so the
        // position is queued and merged on reconnect instead.
        queueOfflineProgress({ completed: false, positionSec, durationSec });
        return;
      }

      sendPlaybackProgress({
        completed: false,
        keepalive: options.keepalive ?? false,
        positionSec,
        durationSec,
      });
    },
    [hash, progressOwnerId, queueOfflineProgress, sendPlaybackProgress]
  );

  useEffect(() => {
    setRecordingPlaying(isPlaying);
  }, [isPlaying, setRecordingPlaying]);

  useEffect(() => {
    return () => {
      setRecordingPlaying(false);
    };
  }, [setRecordingPlaying]);

  useEffect(() => {
    if (positionRestoredRef.current) return;

    // Restore the seek / saved position synchronously: a deferred microtask
    // guarded by a cleanup flag is dropped under React Strict Mode's
    // setup -> cleanup -> setup, so the position would never restore in dev.
    // The positionRestoredRef one-shot guard prevents re-entry / loops.
    /* eslint-disable react-hooks/set-state-in-effect -- one-shot position restore; must stay synchronous (see above) */
    completedLocallyRef.current = isPlaybackCompleted(progressOwnerId, hash);
    if (link) {
      positionRestoredRef.current = true;
      setSeekRequest({ ...link, key: Date.now() });
      return;
    }

    if (!progressOwnerId) return;
    positionRestoredRef.current = true;

    // The offline download owner may load after a manual seek. Save the
    // listener's choice now that we know who owns it, including a seek to zero.
    if (playbackSeekedRef.current) {
      persistCurrentPlaybackPosition({ positionSec: currentTimeRef.current });
      return;
    }
    localPositionAtMountRef.current = getSavedPlaybackPosition(progressOwnerId, hash);
    const savedPosition = localPositionAtMountRef.current;
    if (savedPosition && savedPosition > 0) {
      setSeekRequest({ time: savedPosition, key: Date.now() });
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [hash, link, progressOwnerId, persistCurrentPlaybackPosition]);

  useEffect(() => {
    if (remoteRestoreAppliedRef.current || link) {
      restorePendingRef.current = false;
      return;
    }

    if (!userId) {
      restorePendingRef.current = false;
      restoreFailedRef.current = true;
      return;
    }
    let cancelled = false;
    const loadProgress = async () => {
      if (navigator.onLine) {
        await flushPendingPlaybackProgress(userId);
      }
      const [response, pending] = await Promise.all([
        fetchJson<RemotePlaybackProgressResponse>(
          buildPlaybackProgressUrl(catalogId, hash)
        ),
        getPendingPlaybackProgress(userId, catalogId, hash),
      ]);
      return { pending, response };
    };

    void loadProgress()
      .then(({ pending, response }) => {
        if (
          cancelled ||
          remoteRestoreAppliedRef.current
        ) {
          return;
        }
        remoteRestoreAppliedRef.current = true;
        restorePendingRef.current = false;
        restoreFailedRef.current = false;
        lastServerSyncRef.current = Date.now();
        const localPosition = Math.max(
          0,
          pending?.positionSec ?? localPositionAtMountRef.current ?? 0
        );
        const remoteProgress = response.progress;

        if (completedLocallyRef.current) {
          markPlaybackCompleted(progressOwnerId, hash);
          if (!remoteProgress?.completed) {
            sendPlaybackProgress({
              completed: true,
              keepalive: false,
              positionSec: remoteProgress?.positionSec ?? 0,
              durationSec: remoteProgress?.durationSec ?? 0,
            });
          }
          if (localPosition > 0 || currentTimeRef.current > 0) {
            setSeekRequest({ time: 0, key: Date.now() });
          }
          return;
        }

        // Once the server has observed the real media-ended event, completion
        // is authoritative. A stale browser position must not reopen it midway.
        if (remoteProgress?.completed) {
          completedLocallyRef.current = true;
          markPlaybackCompleted(progressOwnerId, hash);
          if (localPosition > 0 || currentTimeRef.current > 0) {
            setSeekRequest({ time: 0, key: Date.now() });
          }
          return;
        }

        if (playbackSeekedRef.current) {
          sendPlaybackProgress({
            completed: false,
            keepalive: false,
            positionSec: currentTimeRef.current,
            durationSec: durationRef.current,
          });
          return;
        }

        const remotePosition = Math.max(
          0,
          remoteProgress?.positionSec ?? 0
        );
        // A dirty offline position represents a later explicit user action and
        // must win even when it moved backward. Without a pending entry, retain
        // the established furthest-position merge for cross-device restores.
        const mergedPosition = pending
          ? localPosition
          : Math.max(localPosition, remotePosition, currentTimeRef.current);
        const remoteDuration = remoteProgress?.durationSec ?? 0;
        if (remoteDuration > 0) {
          durationRef.current = remoteDuration;
        }

        if (mergedPosition <= 0) return;

        // A position left at the end (e.g. by an older client that saved it
        // after the ended event) is a finished listen, not one to resume.
        if (isAtPlaybackEnd(mergedPosition, durationRef.current)) {
          persistCurrentPlaybackPosition({
            completed: true,
            positionSec: mergedPosition,
            durationSec: durationRef.current,
          });
          setSeekRequest({ time: 0, key: Date.now() });
          return;
        }

        if (pending) {
          savePlaybackPosition(progressOwnerId, hash, mergedPosition, { clearWhenZero: true });
        } else if (mergedPosition > remotePosition) {
          // This is either the one-time migration from browser-only storage or
          // an offline session that advanced further. Import it immediately so
          // the progress is available on the user's other devices.
          persistCurrentPlaybackPosition({
            positionSec: mergedPosition,
            durationSec: remoteDuration,
          });
        } else {
          savePlaybackPosition(progressOwnerId, hash, mergedPosition);
        }

        setSeekRequest({
          time: mergedPosition,
          key: Date.now(),
        });
      })
      .catch(() => {
        if (cancelled) return;
        restorePendingRef.current = false;
        restoreFailedRef.current = true;
        // Explicit seeks made while waiting for the restore were saved
        // locally only. Preserve even a seek to zero for the next sync.
        if (playbackSeekedRef.current && !completedLocallyRef.current) {
          queueOfflineProgress({
            completed: false,
            positionSec: currentTimeRef.current,
            durationSec: durationRef.current,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    catalogId,
    hash,
    persistCurrentPlaybackPosition,
    queueOfflineProgress,
    sendPlaybackProgress,
    link,
    progressOwnerId,
    userId,
  ]);

  // The player re-attaches its media listeners when this callback changes, so
  // it stays the same for the view's lifetime and reaches the save through a
  // ref (the save changes as the session and download record load).
  const persistRef = useRef(persistCurrentPlaybackPosition);
  useEffect(() => {
    persistRef.current = persistCurrentPlaybackPosition;
  }, [persistCurrentPlaybackPosition]);

  // The player reports its time here about four times a second, also while
  // the page is hidden. Position saving reads it directly; the clock passes it
  // on to the view only while the page is visible.
  const setCurrentTime = useCallback((time: number) => {
    if (linkInAddressRef.current) {
      linkInAddressRef.current = false;
      dropPlaybackLink();
    }
    clock.set(time);
    currentTimeRef.current = time;
    if (linkEndRef.current !== undefined && time >= linkEndRef.current) {
      linkEndRef.current = undefined;
    }
    // Persist periodically during long uninterrupted playback. Pause, hide,
    // navigation and completion are handled separately below.
    if (!isPlayingRef.current || time <= 0) return;
    const now = Date.now();
    if (now - lastLocalSaveRef.current < LOCAL_PLAYBACK_SAVE_INTERVAL_MS) return;
    const serverInterval =
      document.visibilityState === "hidden"
        ? HIDDEN_SERVER_SYNC_INTERVAL_MS
        : SERVER_SYNC_INTERVAL_MS;
    persistRef.current({
      localOnly: now - lastServerSyncRef.current < serverInterval,
    });
  }, [clock]);

  // Attach the beforeunload listener once per hash, not on every timeupdate —
  // the old combined effect was churning window listeners ~4x/second.
  useEffect(() => {
    const handleBeforeUnload = () => {
      persistCurrentPlaybackPosition({ keepalive: true });
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [persistCurrentPlaybackPosition]);

  useEffect(() => {
    const handlePageHide = () => {
      persistCurrentPlaybackPosition({ keepalive: true });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        persistCurrentPlaybackPosition({ keepalive: true });
      }
    };

    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [persistCurrentPlaybackPosition]);

  useEffect(() => {
    return () => {
      persistCurrentPlaybackPosition({ keepalive: true });
    };
  }, [persistCurrentPlaybackPosition]);

  const handleAudioEnded = useCallback((duration: number) => {
    const resolvedDuration = duration > 0 ? duration : durationRef.current;
    persistCurrentPlaybackPosition({
      completed: true,
      positionSec: resolvedDuration || currentTimeRef.current,
      durationSec: resolvedDuration,
      keepalive: true,
    });
  }, [persistCurrentPlaybackPosition]);

  const handleDurationChange = useCallback((duration: number) => {
    if (Number.isFinite(duration) && duration > 0) {
      durationRef.current = duration;
    }
  }, []);

  const handlePlayingChange = useCallback((playing: boolean) => {
    isPlayingRef.current = playing;
    if (playing) linkUnplayedRef.current = false;
    clock.setPlaying(playing);
    setIsPlaying(playing);
    if (!playing) {
      persistCurrentPlaybackPosition();
    }
  }, [clock, persistCurrentPlaybackPosition]);

  const noteSeek = useCallback((time: number) => {
    playbackSeekedRef.current = true;
    linkUnplayedRef.current = false;
    linkEndRef.current = undefined;
    currentTimeRef.current = time;
    persistCurrentPlaybackPosition({ positionSec: time });
  }, [persistCurrentPlaybackPosition]);

  // Transcript clicks are handed to the player as a seek request.
  const handleSeek = useCallback((time: number) => {
    noteSeek(time);
    setSeekRequest({ time, key: Date.now() });
  }, [noteSeek]);

  // A bookmark plays from its time, also when the recording is paused.
  const handlePlayFrom = useCallback((time: number) => {
    noteSeek(time);
    setSeekRequest({ time, autoPlay: true, key: Date.now() });
  }, [noteSeek]);

  // The player has already moved the media element; sending its own seek
  // back as a request would seek a second time and restart the audio request.
  const handlePlayerSeek = useCallback((time: number) => {
    noteSeek(time);
    clock.set(time);
  }, [clock, noteSeek]);

  // The page takes the player down when it cannot load the recording and
  // brings a new one back later. That one must continue where the listener
  // was, not carry out the last request a second time and start playing.
  const handlePlayerUnmount = useCallback(() => {
    // Its pause event is not heard any more.
    isPlayingRef.current = false;
    clock.setPlaying(false);
    setIsPlaying(false);
    const time = currentTimeRef.current;
    if (time <= 0 && !playbackSeekedRef.current) return;
    setSeekRequest({ time, end: linkEndRef.current, key: Date.now() });
  }, [clock]);

  return {
    clock,
    handleAudioEnded,
    handleDurationChange,
    handlePlayFrom,
    handlePlayerSeek,
    handlePlayerUnmount,
    handlePlayingChange,
    handleSeek,
    playerRef,
    progressOwnerId,
    seekRequest,
    setCurrentTime,
  };
}
