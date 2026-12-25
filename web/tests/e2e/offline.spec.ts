/**
 * Offline mode E2E tests.
 *
 * Covers the offline banner, the download control, the service worker's
 * network fallback for streaming audio, the Downloads page, and offline
 * playback of a downloaded recording. Chromium only: Playwright's offline
 * emulation and service worker support are most reliable there.
 */

import { test, expect } from './helpers/base-test';
import type { APIRequestContext } from '@playwright/test';
import type { AudioCacheMeta } from '../../src/lib/offline/audio-cache-format';
import { createUser, deleteUser, loginAs, loginAsEmail } from './helpers/auth';
import {
  URLS,
  FIRST_RECORDING,
  LONG_RECORDING,
  TEST_AUDIO_FILES,
  TEST_CATALOG_ID,
  TEST_EVENTS,
} from './helpers/fixtures';
import {
  dragPlaybackTo,
  expectPlaybackAdvances,
  isAudioResponse,
  waitForPageReady,
} from './helpers/navigation';
import {
  clearOfflineStorage,
  downloadButton,
  downloadCurrentRecording,
  expectDownloadStatus,
  openCuttableServer,
  setOffline,
  waitForDownloadsShell,
  waitForOfflineIndicator,
  waitForOfflineIndicatorGone,
  waitForServiceWorker,
} from './helpers/offline';

/**
 * Playwright's WebKit build cannot navigate to a document served by a
 * service worker in its offline mode ("WebKit encountered an internal error").
 * The test that cuts the server covers such pages there.
 */
function skipOfflineNavigationOnWebKit(browserName: string) {
  test.skip(
    browserName === 'webkit',
    'Playwright WebKit cannot load a service-worker-served document offline',
  );
}

async function getEventIdByTitle(
  request: APIRequestContext,
  title: string,
): Promise<number> {
  const params = new URLSearchParams({
    search: title,
    limit: '50',
  });
  const response = await request.get(
    `/api/catalogs/${TEST_CATALOG_ID}/events?${params.toString()}`,
  );
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as {
    events: Array<{ id: number; title: string | null }>;
  };
  const event = body.events.find((item) => item.title === title);
  if (!event) throw new Error(`Seeded event not found: ${title}`);
  return event.id;
}

test.describe('Offline Mode', () => {
  test.skip(
    ({ browserName }) => browserName === 'firefox',
    'Offline tests require Chromium or WebKit',
  );

  test.describe('Connectivity indicator', () => {
    test('shows a crossed-Wi-Fi indicator in the header that leads to Downloads', async ({
      page,
      context,
    }) => {
      await loginAs(page, 'reader');
      await page.goto(URLS.catalog);
      await waitForPageReady(page);

      const indicator = page.getByTestId('offline-indicator');
      await expect(indicator).not.toBeVisible();

      await setOffline(context, true);
      await waitForOfflineIndicator(page);
      // Downloads returns to the page it was opened from.
      await expect(indicator).toHaveAttribute('href', /^\/downloads\?backTo=%2Fcatalog/);
      await expect(indicator).toHaveAccessibleName(/offline/i);

      await setOffline(context, false);
      await waitForOfflineIndicatorGone(page);
    });
  });

  test.describe('Download control', () => {
    test('download button is visible and idle on the recording page', async ({
      page,
    }) => {
      await loginAs(page, 'reader');
      await clearOfflineStorage(page);
      await page.goto(URLS.recording(FIRST_RECORDING.hash));
      await waitForPageReady(page);
      await waitForServiceWorker(page);

      await expect(downloadButton(page)).toBeVisible({ timeout: 10_000 });
      await expectDownloadStatus(page, 'none');
    });

    test('downloads a recording and lists it on the Downloads page', async ({
      page,
    }) => {
      await loginAs(page, 'reader');
      await clearOfflineStorage(page);
      await page.goto(URLS.recording(FIRST_RECORDING.hash));
      await waitForPageReady(page);
      await waitForServiceWorker(page);

      await downloadCurrentRecording(page);

      await page.goto('/downloads');
      await waitForPageReady(page);
      const card = page.getByTestId(`download-card-${FIRST_RECORDING.hash}`);
      await expect(card).toBeVisible();
      await expect(card).toHaveAttribute('data-status', 'complete');

      await page.getByTestId(`download-remove-${FIRST_RECORDING.hash}`).click();
      await expect(card).not.toBeVisible();
      await expect(page.getByTestId('downloads-empty')).toBeVisible();
    });

    test('a download cut off by a lost connection finishes when the app is opened again', async ({
      page,
      baseURL,
    }) => {
      await loginAs(page, 'reader');
      const server = await openCuttableServer(baseURL!);
      try {
        await page.goto(server.url + URLS.recording(FIRST_RECORDING.hash));
        await waitForPageReady(page);
        await waitForServiceWorker(page);

        await server.cut();
        await downloadButton(page).click();
        await expectDownloadStatus(page, 'paused');

        // The connection returns while the app is closed, so nothing tells the
        // new page that it came back.
        await page.goto('about:blank');
        await server.restore();
        await page.goto(server.url + URLS.recording(FIRST_RECORDING.hash));
        await expectDownloadStatus(page, 'complete', 30_000);
      } finally {
        await server.cut();
      }
    });
  });

  test.describe('Service Worker network fallback', () => {
    test('streams audio that is not downloaded straight from the server', async ({
      page,
    }) => {
      await loginAs(page, 'reader');
      await clearOfflineStorage(page);
      await page.goto(URLS.recording(FIRST_RECORDING.hash));
      await waitForPageReady(page);
      await waitForServiceWorker(page);

      // Load the page again under the worker, and listen from the start:
      // WebKit fetches this short recording as the page loads and requests
      // nothing more on play.
      const audioResponsePromise = page.waitForResponse(isAudioResponse, {
        timeout: 10_000,
      });
      await page.reload();
      await waitForPageReady(page);
      const audioResponse = await audioResponsePromise;
      expect([200, 206]).toContain(audioResponse.status());

      const audio = page.locator('audio');
      const positionBeforePlay = await audio.evaluate(
        (element: HTMLAudioElement) => element.currentTime,
      );
      await page.getByTestId('audio-play-button').click();
      await expect
        .poll(
          () => audio.evaluate((element: HTMLAudioElement) => element.currentTime),
          { timeout: 10_000 },
        )
        .toBeGreaterThan(positionBeforePlay + 0.5);
    });
  });

  test.describe('Offline playback', () => {
    test('playback that started online continues uninterrupted when connectivity drops', async ({
      page,
      context,
      browserName,
    }) => {
      await loginAs(page, 'listener');
      await clearOfflineStorage(page);
      const event = TEST_EVENTS[0];
      const eventId = await getEventIdByTitle(page.request, event.title);

      await page.goto(URLS.event(eventId));
      await waitForPageReady(page);
      await waitForServiceWorker(page);
      const eventDownload = page
        .getByTestId('download-button')
        .filter({ visible: true })
        .filter({ has: page.locator('svg') })
        .first();
      await eventDownload.click();
      await expect(eventDownload).toHaveAttribute('data-status', 'complete', {
        timeout: 120_000,
      });

      // The completed package must be the media source before playing: the
      // local marker on the worker-served URL.
      const audio = page.locator('audio');
      await expect
        .poll(
          () => audio.evaluate((element: HTMLAudioElement) => element.currentSrc),
          { timeout: 15_000 },
        )
        .toMatch(/[?&]local=1(&|$)/);
      await page.getByTestId('audio-play-button').click();
      await expect
        .poll(
          () => audio.evaluate((element: HTMLAudioElement) => element.currentTime),
          { timeout: 15_000 },
        )
        .toBeGreaterThan(2);

      // 1. Uninterrupted continuation: pull the plug mid-stream and touch
      // nothing. The position must keep advancing with no error, pause or end.
      const atDisconnect = await audio.evaluate((element: HTMLAudioElement) => ({
        currentTime: element.currentTime,
        bufferedEnd:
          element.buffered.length > 0
            ? element.buffered.end(element.buffered.length - 1)
            : 0,
        duration: element.duration,
      }));
      await setOffline(context, true);
      await waitForOfflineIndicator(page);
      await page.waitForTimeout(4000);
      const playbackState = () =>
        audio.evaluate((element: HTMLAudioElement) => ({
          currentTime: element.currentTime,
          error: element.error?.code ?? null,
          paused: element.paused,
          ended: element.ended,
        }));
      const continued = await playbackState();
      expect(continued).toMatchObject({ error: null, paused: false, ended: false });
      expect(continued.currentTime).toBeGreaterThan(atDisconnect.currentTime + 3);

      // 2. Cache read offline: seek beyond what had been buffered when the
      // connection dropped, or near the end when the small fixture was already
      // buffered whole. In that second case the source assertion above is
      // what proves the bytes came from the package rather than the network.
      //
      // Not on Playwright's Linux WebKit: its GStreamer media stack plays the
      // package through the worker online and after the disconnect, but an
      // offline seek ends in MEDIA_ERR_SRC_NOT_SUPPORTED. Real Safari on an
      // iPhone does this seek through the worker without error (#162), and
      // the Chromium projects cover it here.
      if (browserName === 'webkit') {
        await setOffline(context, false);
        return;
      }
      const seekTarget = Math.min(
        Math.max(atDisconnect.bufferedEnd + 1, atDisconnect.duration - 8),
        atDisconnect.duration - 4,
      );
      await audio.evaluate((element: HTMLAudioElement, target: number) => {
        element.currentTime = target;
      }, seekTarget);
      await page.waitForTimeout(3000);
      const afterSeek = await playbackState();
      expect(afterSeek).toMatchObject({ error: null, paused: false, ended: false });
      expect(afterSeek.currentTime).toBeGreaterThan(seekTarget + 2);
      await expect(page.getByTestId('audio-play-button')).toHaveAttribute(
        'aria-label',
        /pause|buffering/i,
      );

      await setOffline(context, false);
    });

    test('an already-open downloaded event keeps playing after connectivity drops', async ({
      page,
      context,
    }) => {
      await loginAs(page, 'listener');
      await clearOfflineStorage(page);
      const event = TEST_EVENTS[0];
      const eventId = await getEventIdByTitle(page.request, event.title);

      await page.goto(URLS.event(eventId));
      await waitForPageReady(page);
      await waitForServiceWorker(page);
      const eventDownload = page
        .getByTestId('download-button')
        .filter({ visible: true })
        .filter({ has: page.locator('svg') })
        .first();
      await eventDownload.click();
      await expect(eventDownload).toHaveAttribute('data-status', 'complete', {
        timeout: 120_000,
      });

      // The player switches to the downloaded package by itself; every browser
      // plays it through the worker (#162). Playwright's WebKit refuses to
      // start any load while offline, even one the worker answers, so let the
      // package and the Downloads page finish loading first.
      const audio = page.locator('audio');
      await expect
        .poll(
          () =>
            audio.evaluate(
              (element: HTMLAudioElement) =>
                /[?&]local=1(?:&|$)/.test(element.currentSrc) &&
                element.readyState >= HTMLMediaElement.HAVE_METADATA,
            ),
          { timeout: 15_000 },
        )
        .toBe(true);
      await waitForDownloadsShell(page);

      // The page is already open; only the network goes away.
      await setOffline(context, true);
      await waitForOfflineIndicator(page);
      await page.getByTestId('audio-play-button').click();
      await expect
        .poll(
          () => audio.evaluate((element: HTMLAudioElement) => element.currentTime),
          { timeout: 15_000 },
        )
        .toBeGreaterThan(0.5);
      await expect(eventDownload).toHaveAttribute('data-status', 'complete');

      await setOffline(context, false);
    });

    test('a downloaded event advances playback when opened from Downloads offline', async ({
      page,
      context,
      browserName,
    }) => {
      skipOfflineNavigationOnWebKit(browserName);
      await loginAs(page, 'listener');
      await clearOfflineStorage(page);
      const event = TEST_EVENTS[0];
      const eventId = await getEventIdByTitle(page.request, event.title);
      const primaryRecording = TEST_AUDIO_FILES.find(
        (recording) => recording.shortHash === event.primaryRecording,
      );
      if (!primaryRecording) throw new Error('Seeded primary recording not found');

      await page.goto(URLS.event(eventId));
      await waitForPageReady(page);
      await waitForServiceWorker(page);

      const eventDownload = page
        .getByTestId('download-button')
        .filter({ visible: true })
        .filter({ has: page.locator('svg') })
        .first();
      await expect(eventDownload).toHaveAttribute('data-status', 'none');
      await eventDownload.click();
      await expect(eventDownload).toHaveAttribute('data-status', 'complete', {
        timeout: 120_000,
      });
      await waitForDownloadsShell(page);

      await page.goto('/downloads');
      const card = page.getByTestId(
        `download-card-${primaryRecording.hash}`,
      );
      await expect(card).toContainText(event.title, { timeout: 15_000 });
      await setOffline(context, true);
      await waitForOfflineIndicator(page);
      await card.getByRole('link', { name: /open|otevřít/i }).click();
      // Downloads delegates to the normal event page, served offline by the
      // worker at its own URL.
      await expect(page).toHaveURL(
        new RegExp(`/catalog/${TEST_CATALOG_ID}/event/${eventId}\\?backTo=%2Fdownloads$`),
        { timeout: 15_000 },
      );
      // Its back control returns to Downloads, not the events list.
      await expect(page.getByTestId('header-back')).toHaveAttribute(
        'href',
        '/downloads',
      );

      const audio = page.locator('audio');
      await expect(audio).toHaveAttribute('src', /[?&]local=1(?:&|$)/);
      await page.getByTestId('audio-play-button').click();
      await expect
        .poll(
          () =>
            audio.evaluate((element: HTMLAudioElement) => ({
              currentTime: element.currentTime,
              error: element.error?.code ?? null,
              paused: element.paused,
              readyState: element.readyState,
            })),
          { timeout: 15_000 },
        )
        .toMatchObject({
          currentTime: expect.any(Number),
          error: null,
          paused: false,
        });
      await expect
        .poll(
          () =>
            audio.evaluate(
              (element: HTMLAudioElement) => element.currentTime,
            ),
          { timeout: 15_000 },
        )
        .toBeGreaterThan(0.5);
    });

    test('a downloaded recording plays offline and syncs progress on reconnect', async ({
      page,
      context,
      browserName,
    }) => {
      skipOfflineNavigationOnWebKit(browserName);
      // Use a separate account because progress is backend state and the
      // service-worker streaming test runs concurrently as the viewer.
      await loginAs(page, 'listener');
      await clearOfflineStorage(page);
      const progressUrl = `/api/catalogs/${TEST_CATALOG_ID}/recordings/${FIRST_RECORDING.hash}/progress`;
      const initialProgress = await page.request.put(progressUrl, {
        data: {
          positionSec: 20,
          durationSec: 30,
          completed: false,
        },
      });
      expect(initialProgress.ok()).toBe(true);
      await page.goto(URLS.recording(FIRST_RECORDING.hash));
      await waitForPageReady(page);
      await waitForServiceWorker(page);

      // A partial download is valid resumable state. Its next Range request
      // passes through the worker and must not make the worker delete chunk 0.
      const partialMeta: AudioCacheMeta = {
        schemaVersion: 1,
        generation: 'e2e-partial',
        totalSize: 10,
        chunkCount: 1,
        chunkSizes: [5],
        contentType: 'audio/webm',
        complete: false,
      };
      const partialDownloadSurvived = await page.evaluate(
        async ({ catalogId, hash, meta }) => {
          const audioUrl = new URL(
            `/api/catalogs/${catalogId}/recordings/${hash}/audio`,
            window.location.origin,
          ).toString();
          const metaKey = `${audioUrl}?_meta`;
          const chunkKey = `${audioUrl}?_chunk=0`;
          const cache = await caches.open('besedy-audio-v5');
          await cache.put(
            chunkKey,
            new Response(new Uint8Array([0, 1, 2, 3, 4])),
          );
          await cache.put(
            metaKey,
            new Response(JSON.stringify(meta), {
              headers: { 'content-type': 'application/json' },
            }),
          );

          const response = await fetch(audioUrl, {
            headers: { Range: 'bytes=5-9' },
          });
          await response.arrayBuffer();
          const survived = Boolean(
            (await cache.match(metaKey)) && (await cache.match(chunkKey)),
          );
          await Promise.all([cache.delete(metaKey), cache.delete(chunkKey)]);
          return survived;
        },
        {
          catalogId: TEST_CATALOG_ID,
          hash: FIRST_RECORDING.hash,
          meta: partialMeta,
        },
      );
      expect(partialDownloadSurvived).toBe(true);

      await downloadCurrentRecording(page);

      // Completing a download warms the real Downloads route automatically.
      await waitForDownloadsShell(page);

      await setOffline(context, true);
      await page.goto('/downloads');
      const card = page.getByTestId(`download-card-${FIRST_RECORDING.hash}`);
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card).toHaveAttribute('data-status', 'complete');
      await card.getByRole('link', { name: /open|otevřít/i }).click();

      await expect(page).toHaveURL(
        new RegExp(
          `/catalog/${TEST_CATALOG_ID}/recording/${FIRST_RECORDING.hash}\\?backTo=%2Fdownloads$`,
        ),
        { timeout: 15_000 },
      );
      await expect(page.getByTestId('audio-play-button')).toBeVisible({
        timeout: 15_000,
      });

      const playButton = page.getByTestId('audio-play-button');
      await playButton.click();
      await expect(playButton).toHaveAttribute(
        'aria-label',
        /pause|buffering/i,
        { timeout: 10_000 },
      );

      await playButton.click();
      await expect(playButton).toHaveAttribute('aria-label', /play/i);
      const progressSlider = page.getByRole('slider', {
        name: 'Playback progress',
      });
      // Move to a position the server does not have: 10 seconds from the start.
      await progressSlider.press('Home');
      await page.getByTestId('audio-skip-forward').click();
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const request = indexedDB.open('besedy-offline');
            const database = await new Promise<IDBDatabase>(
              (resolve, reject) => {
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
              },
            );
            const transaction = database.transaction(
              'pendingPlaybackProgress',
              'readonly',
            );
            const entries = await new Promise<Array<{ positionSec: number }>>(
              (resolve, reject) => {
                const getAll = transaction
                  .objectStore('pendingPlaybackProgress')
                  .getAll();
                getAll.onsuccess = () => resolve(getAll.result);
                getAll.onerror = () => reject(getAll.error);
              },
            );
            database.close();
            return entries[0]?.positionSec ?? null;
          }),
        )
        .toBe(10);

      await setOffline(context, false);
      // CDP updates navigator.onLine but does not reliably emit the browser
      // lifecycle event that drives reconnect work in the application.
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
      });
      await expect
        .poll(
          async () => {
            const response = await page.request.get(progressUrl);
            if (!response.ok()) return null;
            const body = (await response.json()) as {
              progress: { positionSec: number } | null;
            };
            return body.progress?.positionSec ?? null;
          },
          { timeout: 15_000 },
        )
        .toBe(10);
    });

    // Without Playwright's offline mode, so it covers the iPhone too.
    test('a downloaded recording opens, plays and seeks when the server is gone', async ({
      page,
      baseURL,
    }) => {
      await loginAs(page, 'listener');
      const server = await openCuttableServer(baseURL!);
      try {
        await page.goto(server.url + URLS.recording(LONG_RECORDING.hash));
        await waitForPageReady(page);
        await waitForServiceWorker(page);
        await downloadCurrentRecording(page);
        await waitForDownloadsShell(page);
      } finally {
        await server.cut();
      }

      // A fresh document at the recording's own address.
      await page.goto(server.url + URLS.recording(LONG_RECORDING.hash));
      await expect(page.locator('audio')).toHaveAttribute('src', /[?&]local=1(?:&|$)/, {
        timeout: 15_000,
      });
      await page.getByTestId('audio-play-button').click();
      await expectPlaybackAdvances(page);
      await dragPlaybackTo(page, 0.9);
      await expectPlaybackAdvances(page);

      await page.goto(server.url + URLS.catalog);
      await expect(page.getByTestId(`download-card-${LONG_RECORDING.hash}`)).toBeVisible({
        timeout: 15_000,
      });
    });

    test('a long recording seeks offline and shows its transcript', { tag: '@smoke' }, async ({
      page,
      context,
      browserName,
    }) => {
      skipOfflineNavigationOnWebKit(browserName);
      // Only accounts that may keep a transcript get it with the download.
      const reader = await createUser('reader', ['download_transcripts']);
      try {
        await loginAsEmail(page, reader);
        await page.goto(URLS.recording(LONG_RECORDING.hash));
        await waitForPageReady(page);
        await waitForServiceWorker(page);
        await downloadCurrentRecording(page);
        await waitForDownloadsShell(page);

        await setOffline(context, true);
        await page.getByTestId('offline-indicator').click();
        const card = page.getByTestId(`download-card-${LONG_RECORDING.hash}`);
        await card.getByRole('link', { name: /open|otevřít/i }).click();
        await expect(
          page.getByText('Dobrý den, vítejte u dnešního rozhovoru.').first(),
        ).toBeVisible({ timeout: 15_000 });

        await expect(page.locator('audio')).toHaveAttribute('src', /[?&]local=1(?:&|$)/);
        await page.getByTestId('audio-play-button').click();
        await expectPlaybackAdvances(page);
        // One seek leaves the first download chunk, the other returns to it.
        await dragPlaybackTo(page, 0.9);
        await expectPlaybackAdvances(page);
        await dragPlaybackTo(page, 0.05);
        await expectPlaybackAdvances(page);

        // Downloads checks that every piece is still there before saying so.
        await page.goto('/downloads');
        await expect(card).toHaveAttribute('data-status', 'complete', { timeout: 15_000 });
      } finally {
        await deleteUser(reader);
      }
    });

    test('an offline navigation keeps its URL and explains what is unavailable', async ({
      page,
      context,
      browserName,
    }) => {
      skipOfflineNavigationOnWebKit(browserName);
      await loginAs(page, 'reader');
      await page.goto('/downloads');
      await waitForPageReady(page);
      await waitForServiceWorker(page);

      await setOffline(context, true);
      await page.goto('/settings');
      await expect(page).toHaveURL(/\/settings$/);
      await expect(page.getByTestId('offline-unavailable')).toBeVisible();
      await expect(page.getByRole('banner')).toBeVisible();

      await setOffline(context, false);
    });

    test('a downloaded event cold-starts at its normal URL and offline catalog navigation opens Downloads', async ({
      page,
      context,
      browserName,
    }) => {
      skipOfflineNavigationOnWebKit(browserName);
      await loginAs(page, 'listener');
      await clearOfflineStorage(page);
      const event = TEST_EVENTS[0];
      const eventId = await getEventIdByTitle(page.request, event.title);

      await page.goto(URLS.event(eventId));
      await waitForPageReady(page);
      await waitForServiceWorker(page);
      const eventDownload = page
        .getByTestId('download-button')
        .filter({ visible: true })
        .filter({ has: page.locator('svg') })
        .first();
      await eventDownload.click();
      await expect(eventDownload).toHaveAttribute('data-status', 'complete', {
        timeout: 120_000,
      });
      await waitForDownloadsShell(page);

      // A fresh document at the normal event URL, without a connection.
      await setOffline(context, true);
      await page.goto(URLS.event(eventId));
      await expect(page).toHaveURL(
        new RegExp(`/catalog/${TEST_CATALOG_ID}/event/${eventId}$`),
      );
      await expect(page.getByRole('banner')).toBeVisible();
      await expect(page.getByTestId('audio-play-button')).toBeVisible({
        timeout: 15_000,
      });

      // A failed catalog navigation shows Downloads directly. It needs no
      // catalog API response or second navigation to reach the local library.
      await page.goto(URLS.catalog);
      await expect(page).toHaveURL(URLS.catalog);
      await expect(page.getByTestId('downloads-storage')).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId('offline-unavailable')).toHaveCount(0);
      await page.getByRole('link', { name: /open|otevřít/i }).first().click();
      await expect(page).toHaveURL(
        `${URLS.event(eventId)}?backTo=%2Fdownloads`,
        { timeout: 15_000 },
      );
      await expect(page.getByTestId('audio-play-button')).toBeVisible({
        timeout: 15_000,
      });
      const audio = page.locator('audio');
      const positionBeforePlay = await audio.evaluate(
        (element: HTMLAudioElement) => element.currentTime,
      );
      await page.getByTestId('audio-play-button').click();
      await expect
        .poll(
          () => audio.evaluate((element: HTMLAudioElement) => element.currentTime),
          { timeout: 15_000 },
        )
        .toBeGreaterThan(positionBeforePlay + 0.2);

      // Back online in the same session-free document: the header must show
      // the signed-in account again, not a sign-in button.
      await setOffline(context, false);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
      });
      await waitForOfflineIndicatorGone(page);
      // The menu renders a trigger per layout; one of them is visible.
      await expect(
        page.getByTestId('user-menu-trigger').filter({ visible: true }).first(),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page.getByRole('link', { name: /sign in|přihlásit/i }),
      ).toHaveCount(0);
    });
  });
});
