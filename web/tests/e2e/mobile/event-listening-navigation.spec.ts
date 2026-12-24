import { test, expect } from '../helpers/base-test';
import type { Locator } from '@playwright/test';
import { loginAs } from '../helpers/auth';
import {
  FIRST_RECORDING,
  TEST_AUDIO_FILES,
  TEST_CATALOG_ID,
  TEST_EVENTS,
  URLS,
} from '../helpers/fixtures';
import { waitForPageReady } from '../helpers/navigation';

interface EventItem {
  id: number;
  dateYear: number;
  dateMonth: number | null;
  dateDay: number | null;
}

interface ControlRect {
  height: number;
  width: number;
  x: number;
  y: number;
}

function rectanglesOverlap(first: ControlRect, second: ControlRect): boolean {
  return (
    first.x < second.x + second.width &&
    first.x + first.width > second.x &&
    first.y < second.y + second.height &&
    first.y + first.height > second.y
  );
}

async function requireBoundingBox(
  locator: Locator,
  viewportWidth: number,
): Promise<ControlRect> {
  const rect = await locator.boundingBox();
  if (!rect) {
    throw new Error(`Missing player geometry at ${viewportWidth}px`);
  }
  return rect;
}

test.describe('Mobile event listening flow', () => {
  test('landscape controls stay within reach while reading', async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    // Not the reader: this saves a listening position, and the offline tests
    // expect the reader to start this recording fresh.
    await loginAs(page, 'downloader');
    await page.goto(URLS.recording(FIRST_RECORDING.hash));
    await expect(page.locator('[data-segment-index]').first()).toBeVisible();

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const compact = page.locator('[data-compact-player]');
    await expect(compact.getByTestId('audio-play-button')).toBeInViewport();
    await compact.getByTestId('audio-skip-forward').click();
    await expect.poll(() => page.locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime))
      .toBeGreaterThanOrEqual(10);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(compact).toHaveCount(0);
  });

  test('player controls stay separated at narrow mobile widths', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await loginAs(page, 'listener');
    await page.goto(URLS.recording(FIRST_RECORDING.hash));
    await waitForPageReady(page);

    const skipBackward = page.getByTestId('audio-skip-backward');
    const play = page.getByTestId('audio-play-button');
    const skipForward = page.getByTestId('audio-skip-forward');
    const volume = page
      .getByRole('button', { name: /mute/i })
      .filter({ visible: true });
    const diagnostics = page.getByRole('button', { name: /playback diagnostics/i });
    const cache = page
      .getByTestId('download-button')
      .filter({ visible: true });
    const progressSlider = page.locator("[data-slot='slider']").first();
    const progressThumb = progressSlider.locator("[data-slot='slider-thumb']");

    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 844 });

      await expect(skipBackward).toBeVisible();
      await expect(play).toBeVisible();
      await expect(skipForward).toBeVisible();
      await expect(volume).toBeVisible();
      await expect(cache).toBeVisible();

      const [backRect, playRect, forwardRect, volumeRect, cacheRect, sliderRect, thumbRect] =
        await Promise.all([
          requireBoundingBox(skipBackward, width),
          requireBoundingBox(play, width),
          requireBoundingBox(skipForward, width),
          requireBoundingBox(volume, width),
          requireBoundingBox(cache, width),
          requireBoundingBox(progressSlider, width),
          requireBoundingBox(progressThumb, width),
        ]);

      expect(playRect.x - (backRect.x + backRect.width)).toBeGreaterThanOrEqual(
        11,
      );
      expect(forwardRect.x - (playRect.x + playRect.width)).toBeGreaterThanOrEqual(
        11,
      );
      expect(rectanglesOverlap(forwardRect, volumeRect)).toBe(false);
      // Five secondary actions share this row. Centre the bookmark below
      // play and check the whole row, including the diagnostics hit target.
      const bookmarkRect = await requireBoundingBox(
        page.getByTestId('audio-bookmark').filter({ visible: true }), width,
      );
      const timerRect = await requireBoundingBox(
        page.getByTestId('sleep-timer-button').filter({ visible: true }), width,
      );
      const row = [cacheRect, await requireBoundingBox(diagnostics, width), bookmarkRect, volumeRect, timerRect];
      expect(Math.abs(playRect.x + playRect.width / 2 - (bookmarkRect.x + bookmarkRect.width / 2)))
        .toBeLessThanOrEqual(1);
      expect(cacheRect.x).toBeGreaterThanOrEqual(0);
      expect(timerRect.x + timerRect.width).toBeLessThanOrEqual(width);
      for (let i = 1; i < row.length; i++) {
        expect(row[i].x).toBeGreaterThanOrEqual(row[i - 1].x + row[i - 1].width);
      }
      expect(cacheRect.width).toBeGreaterThanOrEqual(48);
      expect(cacheRect.height).toBeGreaterThanOrEqual(48);
      expect(sliderRect.height).toBeGreaterThanOrEqual(44);
      expect(thumbRect.width).toBeGreaterThanOrEqual(24);
      expect(thumbRect.height).toBeGreaterThanOrEqual(24);
    }
  });

  test('listener can sort events, see progress, and move through the event order', async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name === 'Desktop Chrome',
      'This flow exercises the mobile event controls',
    );
    // Not the listener: smoke.spec.ts plays this event to its end as the
    // listener. That marks it as listened for good, which hides the percentage.
    await loginAs(page, 'downloader');
    await page.goto(URLS.catalog);
    await waitForPageReady(page);

    const archivePrimaryHash = TEST_AUDIO_FILES.find(
      (file) => file.shortHash === TEST_EVENTS[2].primaryRecording,
    )?.hash;
    expect(archivePrimaryHash).toBeTruthy();

    const progressStatus = await page.evaluate(
      async ({ catalogId, hash }) => {
        const response = await fetch(
          `/api/catalogs/${catalogId}/recordings/${hash}/progress`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ positionSec: 60, durationSec: 120 }),
          },
        );
        return response.status;
      },
      { catalogId: TEST_CATALOG_ID, hash: archivePrimaryHash! },
    );
    expect(progressStatus).toBe(200);

    await page.reload();
    await waitForPageReady(page);

    // Pin the list to Location X. events.spec.ts toggles the release state of
    // the Location Y event on Desktop Chrome, so under fullyParallel a listener
    // sees two or three events depending on ordering, and the detail page
    // fetches its sequence separately from the list. Both Location X events
    // are always released, and the sequence navigation follows the persisted
    // list filter, so the list and the detail page share one stable event set.
    await page.getByRole('button', { name: 'Filters' }).click();
    // The desktop table header renders a second, CSS-hidden location select.
    const locationSelect = page
      .getByLabel('Location filter')
      .filter({ visible: true });
    await locationSelect.selectOption({ label: TEST_EVENTS[0].location });
    const locationId = await locationSelect.inputValue();
    expect(locationId).not.toBe('all');

    const eventsResponse = await page.request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/events?limit=200&sort=date&dir=desc&location=${locationId}`,
    );
    expect(eventsResponse.ok()).toBeTruthy();
    const eventList = (await eventsResponse.json()) as {
      events: EventItem[];
    };
    expect(eventList.events).toHaveLength(2);
    const [newest, oldest] = eventList.events;
    await expect(page.locator('[data-testid^="event-card-"]')).toHaveCount(2);

    const sortButton = page.getByTestId('mobile-event-date-sort');
    await expect(sortButton).toBeVisible();
    await expect(sortButton).toHaveAccessibleName(/newest first/i);
    const newestCard = page.getByTestId(`event-card-${newest.id}`);
    await expect(newestCard).toBeVisible();
    await expect(newestCard.getByLabel('50% listened')).toBeVisible();

    const listScreenshot = testInfo.outputPath('events-mobile-progress.png');
    await page.screenshot({ path: listScreenshot, fullPage: true });
    await testInfo.attach('Events mobile list with progress', {
      path: listScreenshot,
      contentType: 'image/png',
    });

    await sortButton.click();
    await expect(sortButton).toHaveAccessibleName(/oldest first/i);
    const eventCards = page.locator('[data-testid^="event-card-"]');
    await expect(eventCards.first()).toHaveAttribute(
      'data-testid',
      `event-card-${oldest.id}`,
    );

    await eventCards.first().click();
    await expect(page).toHaveURL(URLS.event(oldest.id));
    const eventNavigation = page.getByTestId('event-sequence-navigation');
    await expect(eventNavigation).toBeVisible();
    await expect(eventNavigation.getByText('1 of 2')).toBeVisible();
    await expect(
      eventNavigation.getByRole('button', { name: 'Previous' }),
    ).toBeDisabled();
    await expect(
      eventNavigation.getByRole('button', { name: 'Next' }),
    ).toBeEnabled();

    const detailScreenshot = testInfo.outputPath('event-mobile-navigation.png');
    await page.screenshot({ path: detailScreenshot, fullPage: true });
    await testInfo.attach('Event mobile previous and next', {
      path: detailScreenshot,
      contentType: 'image/png',
    });

    await eventNavigation.getByRole('button', { name: 'Next' }).click();
    await expect(page).toHaveURL(URLS.event(newest.id));
    await expect(
      page.getByTestId('event-sequence-navigation').getByText('2 of 2'),
    ).toBeVisible();
    await expect(
      page
        .getByTestId('event-sequence-navigation')
        .getByRole('button', { name: 'Previous' }),
    ).toBeEnabled();
  });
});
