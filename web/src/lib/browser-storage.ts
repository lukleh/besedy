type BrowserStorage = 'localStorage' | 'sessionStorage';

/** Optional browser persistence must not turn a working action into a failure. */
export function readStoredString(key: string, storage: BrowserStorage = 'localStorage'): string | null {
  try { return globalThis[storage].getItem(key); } catch { return null; }
}

export function writeStoredString(key: string, value: string, storage: BrowserStorage = 'localStorage'): void {
  try { globalThis[storage].setItem(key, value); } catch { /* Storage is optional. */ }
}

export function removeStoredValue(key: string, storage: BrowserStorage = 'localStorage'): void {
  try { globalThis[storage].removeItem(key); } catch { /* Storage is optional. */ }
}

/** One-time reset of browser state that predates the current storage contracts. */
const CURRENT_BROWSER_STORAGE = "besedy-browser-storage-v2";

export function migrateBrowserStorage(): void {
  if (typeof window === "undefined") return;
  try {
    if (localStorage.getItem(CURRENT_BROWSER_STORAGE) === "1") return;
    for (const key of [
      "besedy-timestamps", "besedy-speaker-labels",
      "besedy-sw-update-dismissed", "besedy-sw-update-dismissed-deadline",
    ]) localStorage.removeItem(key);
    // Older playback entries have no listener, so they cannot be imported.
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && /^besedy-playback-(completed-)?[0-9a-f]{64}$/.test(key)) {
        localStorage.removeItem(key);
      }
    }
    localStorage.removeItem("besedy-browser-storage-v1");
    localStorage.setItem(CURRENT_BROWSER_STORAGE, "1");
  } catch {
    // Storage restrictions must not prevent opening the current application.
  }
}
