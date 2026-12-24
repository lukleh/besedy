import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from './helpers/base-test';
import { loginAs } from './helpers/auth';
import { TEST_AUDIO_FILES, URLS } from './helpers/fixtures';
import { waitForPageReady } from './helpers/navigation';
import { waitForServiceWorker } from './helpers/offline';

// The runtime accepts only versions in the form resolve_web_version.sh emits.
const BUILD_B_VERSION = `web-v2-${'b'.repeat(40)}`;

test.describe('Service worker updates', () => {
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Service workers require Chromium',
  );

  test('installs build B, activates it from the banner, and reloads', async ({
    context,
    page,
  }) => {
    const workerSource = readFileSync(
      resolve(process.cwd(), 'public/sw.js'),
      'utf8',
    );
    let servedOldWorker = false;

    // The local test image is built with WEB_VERSION=unknown, so the real
    // /api/version answers with no usable version and the runtime treats the
    // deployment as unreachable, which defers the reload indefinitely. Answer
    // the probe with a versioned payload for build B instead.
    await context.route('**/api/version', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          commit: 'build-b',
          commitShort: 'build-b',
          webVersion: BUILD_B_VERSION,
          buildTime: null,
          environment: 'test',
        }),
      });
    });

    await context.route('**/sw.js', async (route) => {
      if (servedOldWorker) {
        await route.continue();
        return;
      }

      servedOldWorker = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: `${workerSource}\n// E2E web version: build-a\n`,
      });
    });

    await loginAs(page, 'reader');
    await page.goto(URLS.catalog);
    await waitForPageReady(page);

    // Reload once build A is in control, so that the page under test started
    // with a worker and does not take build B for its first install.
    await waitForServiceWorker(page);
    await page.reload();
    await waitForPageReady(page);

    await context.unroute('**/sw.js');
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration?.update();
    });

    await expect
      .poll(() =>
        page.evaluate(async () =>
          Boolean((await navigator.serviceWorker.getRegistration())?.waiting),
        ),
      )
      .toBe(true);

    await expect(
      page.getByText(/Update available|Aktualizace dostupná/i).first(),
    ).toBeVisible();

    const reloaded = page.waitForEvent('load');
    await page
      .getByRole('button', {
        name: /Refresh to update|Obnovit pro aktualizaci/i,
      })
      .click();
    await reloaded;
    await waitForPageReady(page);

    await expect
      .poll(() =>
        page.evaluate(async () =>
          Boolean((await navigator.serviceWorker.getRegistration())?.waiting),
        ),
      )
      .toBe(false);
    await expect(
      page.getByText(/Update available|Aktualizace dostupná/i),
    ).toHaveCount(0);
  });

  test('reloads from the banner when the page was open before the first worker', async ({
    context,
    page,
  }) => {
    await context.route('**/api/version', async (route) => {
      await route.fulfill({
        json: { webVersion: `web-v2-${'b'.repeat(40)}` },
      });
    });
    let loads = 0;
    page.on('load', () => {
      loads += 1;
    });

    // The first page of a new browser context registers the first worker, so
    // it always loads without one.
    await loginAs(page, 'reader');
    await waitForServiceWorker(page);
    await waitForPageReady(page);
    expect(loads, 'the first install must not reload the page').toBe(1);

    // A new script URL is an update too. Do not serve the first worker through
    // context.route here: the reload below then never finishes in Playwright.
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js?build=b', {
        updateViaCache: 'none',
      });
    });

    const reloaded = page.waitForEvent('load');
    await page
      .getByRole('button', {
        name: /Refresh to update|Obnovit pro aktualizaci/i,
      })
      .click();
    await reloaded;
    expect(
      await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL),
    ).toMatch(/\/sw\.js\?build=b$/);
  });

  test('does not reload when playback pauses after an update was found', async ({
    context,
    page,
  }) => {
    // An update reloads the page only once the server has answered with a
    // version, so without this nothing would reload it here in any case.
    await context.route('**/api/version', async (route) => {
      await route.fulfill({ json: { webVersion: BUILD_B_VERSION } });
    });

    await loginAs(page, 'reader');
    await waitForServiceWorker(page);
    // The longest recording, from its start: it must still be playing when the
    // update is found. ?seek=0 skips the saved listening position.
    await page.goto(`${URLS.recording(TEST_AUDIO_FILES[3].hash)}?seek=0`);
    await waitForPageReady(page);

    const audio = page.locator('audio').first();
    const isPaused = () =>
      audio.evaluate((element: HTMLAudioElement) => element.paused);
    const playButton = page.getByTestId('audio-play-button').first();
    await playButton.click();
    await expect
      .poll(() =>
        audio.evaluate((element: HTMLAudioElement) => element.currentTime),
      )
      .toBeGreaterThan(0.5);

    const refresh = page.getByRole('button', {
      name: /Refresh to update|Obnovit pro aktualizaci/i,
    });
    await expect(refresh).toHaveCount(0);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js?build=b', {
        updateViaCache: 'none',
      });
    });
    await expect(refresh).toBeVisible();
    expect(await isPaused(), 'the update must be found during playback').toBe(
      false,
    );

    // A reload would start with a new window, without this mark.
    await page.evaluate(() => {
      Object.assign(window, { openSinceBeforePause: true });
    });
    await playButton.click();
    await expect.poll(isPaused).toBe(true);
    // The page used to reload one second after the pause. Nothing marks a
    // reload that does not come, so this has to be a plain wait.
    await page.waitForTimeout(3000);
    // The update is still offered, and not being applied: that disables the
    // button. The mark comes last, to catch a reload during this check too.
    await expect(refresh).toBeEnabled();
    expect(await page.evaluate(() => 'openSinceBeforePause' in window)).toBe(
      true,
    );
  });
});
