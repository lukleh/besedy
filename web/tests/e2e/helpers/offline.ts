/**
 * Offline mode helpers for E2E tests.
 *
 * The download button exposes `data-testid="download-button"` and a
 * `data-status` attribute mirroring the registry status
 * (none | queued | downloading | paused | error | complete).
 */

import net, { type AddressInfo } from "node:net";
import { Page, BrowserContext, expect } from "@playwright/test";

export type DownloadButtonStatus =
  | "none"
  | "queued"
  | "downloading"
  | "paused"
  | "error"
  | "complete";

export async function setOffline(context: BrowserContext, offline: boolean): Promise<void> {
  await context.setOffline(offline);
}

/**
 * A second address for the test server that can be cut and restored, so that the
 * page's requests fail as they do without a signal. Playwright's own offline mode is
 * no substitute in WebKit: it also blocks what the service worker answers.
 * Cookies ignore the port, so a sign-in at the usual address counts here too.
 */
export async function openCuttableServer(
  serverUrl: string
): Promise<{ url: string; cut: () => Promise<void>; restore: () => Promise<void> }> {
  const { hostname, port } = new URL(serverUrl);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(port), hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  const listen = (at: number) =>
    new Promise<void>((resolve) => server.listen(at, hostname, resolve));
  await listen(0);
  const ownPort = (server.address() as AddressInfo).port;
  return {
    url: `http://${hostname}:${ownPort}`,
    restore: () => listen(ownPort),
    cut: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/** The crossed-Wi-Fi indicator in the header, the app's single connectivity cue. */
export async function waitForOfflineIndicator(page: Page, timeout = 5000): Promise<void> {
  await page.getByTestId("offline-indicator").waitFor({ state: "visible", timeout });
}

export async function waitForOfflineIndicatorGone(page: Page, timeout = 5000): Promise<void> {
  await expect(page.getByTestId("offline-indicator")).not.toBeVisible({ timeout });
}

/** The first visible download button on the page (player, card, or event header). */
export function downloadButton(page: Page) {
  return page.getByTestId("download-button").filter({ visible: true }).first();
}

export async function expectDownloadStatus(
  page: Page,
  status: DownloadButtonStatus,
  timeout = 5000
): Promise<void> {
  await expect(downloadButton(page)).toHaveAttribute("data-status", status, { timeout });
}

/**
 * Start a download from the current page and wait for it to complete.
 * Large files can take a while, hence the generous default timeout.
 */
export async function downloadCurrentRecording(page: Page, timeout = 120_000): Promise<void> {
  const button = downloadButton(page);
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("data-status", "none");
  await button.click();
  await expect(button).toHaveAttribute("data-status", "complete", { timeout });
}

/** Wait until a service worker controls the page. */
export async function waitForServiceWorker(page: Page, timeout = 10_000): Promise<void> {
  await page.waitForFunction(
    () => "serviceWorker" in navigator && navigator.serviceWorker.controller !== null,
    { timeout }
  );
}

/**
 * Wait until the Downloads page is ready for offline use. A finished download
 * loads that page in a hidden frame to cache it. Going offline while the frame
 * is loading leaves its scripts uncached, and WebKit reports each failed one
 * as a page error.
 */
export async function waitForDownloadsShell(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const cache = await caches.open("besedy-offline-shell-v1");
        return Boolean(await cache.match("/downloads"));
      })
    )
    .toBe(true);
  await expect(page.locator('iframe[src^="/downloads?warm"]')).toHaveCount(0, {
    timeout: 15_000,
  });
}

/** Delete every offline cache and the downloads registry. */
export async function clearOfflineStorage(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith("besedy-")).map((name) => caches.delete(name)));
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase("besedy-offline");
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });
}
