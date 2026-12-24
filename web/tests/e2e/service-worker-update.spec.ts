import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from './helpers/base-test';
import { loginAs } from './helpers/auth';
import { URLS } from './helpers/fixtures';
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
});
