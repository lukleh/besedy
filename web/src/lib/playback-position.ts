const PLAYBACK_POSITION_PREFIX = "besedy-playback-position:";
const PLAYBACK_COMPLETION_PREFIX = "besedy-playback-completed:";

function getPlaybackPositionKey(userId: string | null, hash: string) {
  return `${PLAYBACK_POSITION_PREFIX}${userId}:${hash}`;
}

function getPlaybackCompletionKey(userId: string | null, hash: string) {
  return `${PLAYBACK_COMPLETION_PREFIX}${userId}:${hash}`;
}

export function getSavedPlaybackPosition(userId: string | null, hash: string): number | null {
  if (!userId || typeof window === "undefined") return null;

  try {
    const saved = localStorage.getItem(getPlaybackPositionKey(userId, hash));
    if (!saved) {
      return null;
    }

    const parsed = Number.parseFloat(saved);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface SavePlaybackPositionOptions {
  clearWhenZero?: boolean;
}

export function savePlaybackPosition(
  userId: string | null,
  hash: string,
  time: number,
  { clearWhenZero = false }: SavePlaybackPositionOptions = {}
) {
  if (!userId || typeof window === "undefined") return;

  try {
    if (time > 0) {
      localStorage.setItem(getPlaybackPositionKey(userId, hash), String(Math.floor(time)));
      return;
    }

    if (clearWhenZero) {
      localStorage.removeItem(getPlaybackPositionKey(userId, hash));
    }
  } catch {
    // Ignore localStorage errors (quota exceeded, etc.)
  }
}

export function clearPlaybackPosition(userId: string | null, hash: string) {
  if (!userId || typeof window === "undefined") return;

  try {
    localStorage.removeItem(getPlaybackPositionKey(userId, hash));
  } catch {
    // Ignore localStorage errors
  }
}

export function isPlaybackCompleted(userId: string | null, hash: string): boolean {
  if (!userId || typeof window === "undefined") return false;

  try {
    return localStorage.getItem(getPlaybackCompletionKey(userId, hash)) === "true";
  } catch {
    return false;
  }
}

export function markPlaybackCompleted(userId: string | null, hash: string) {
  if (!userId || typeof window === "undefined") return;

  try {
    localStorage.setItem(getPlaybackCompletionKey(userId, hash), "true");
    localStorage.removeItem(getPlaybackPositionKey(userId, hash));
  } catch {
    // Ignore localStorage errors (quota exceeded, etc.)
  }
}

// Unowned progress cannot be attributed to the current listener.
export function retireUnownedPlayback(hash: string) {
  try {
    localStorage.removeItem(`besedy-playback-${hash}`);
    localStorage.removeItem(`besedy-playback-completed-${hash}`);
  } catch {
    // Storage may be disabled.
  }
}
