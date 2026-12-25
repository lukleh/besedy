/**
 * The transcript and the player together: a tap on a time moves the audio, the
 * text being played stays in view, and the reader's own scrolling wins until
 * they ask to go back. The unit tests fake the layout all of this depends on.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./helpers/base-test";
import { createUser, deleteUser, loginAsEmail } from "./helpers/auth";
import { LONG_RECORDING, URLS } from "./helpers/fixtures";
import {
  dragPlaybackTo,
  playbackPosition,
  waitForAudioLength,
  waitForPageReady,
} from "./helpers/navigation";

// The fixture transcript has a segment every five seconds.
const SEGMENT_SECONDS = 5;

let reader: string;

test.beforeEach(async ({ context, page }) => {
  await waitForAudioLength(context);
  reader = await createUser("reader");
  await loginAsEmail(page, reader);
  await page.goto(URLS.recording(LONG_RECORDING.hash));
  await waitForPageReady(page);
  await expect(row(page, 0)).toBeVisible();
});

test.afterEach(() => deleteUser(reader));

function row(page: Page, index: number): Locator {
  return page.locator(`[data-segment-index="${index}"]`);
}

/** The box the transcript scrolls in. */
function box(page: Page): Locator {
  return page.locator('[data-slot="scroll-area-viewport"]').filter({ has: row(page, 0) });
}

function scrollTop(page: Page): Promise<number> {
  return box(page).evaluate((element) => element.scrollTop);
}

/** Whether the word being played is inside the box; null when none is marked. */
function playingWordInView(page: Page): Promise<boolean | null> {
  return box(page).evaluate((element) => {
    const word = element.querySelector("[data-playing]")?.getBoundingClientRect();
    if (!word) return null;
    const { top, bottom } = element.getBoundingClientRect();
    return word.top >= top && word.bottom <= bottom;
  });
}

/** The segment whose word is marked as being played, or null. */
function playingSegment(page: Page): Promise<number | null> {
  return box(page).evaluate((element) => {
    const playing = element.querySelector("[data-playing]")?.closest("[data-segment-index]");
    return playing ? Number(playing.getAttribute("data-segment-index")) : null;
  });
}

test("a tap on a time plays from there and the text keeps up with playback", async ({ page }) => {
  const follow = page.getByRole("button", { name: "Follow playback" });
  await expect(follow).toHaveAttribute("aria-pressed", "true");

  await row(page, 3).getByRole("button", { name: /^Seek to/ }).click();
  await expect.poll(() => playbackPosition(page)).toBe(3 * SEGMENT_SECONDS);
  await expect.poll(() => playingSegment(page)).toBe(3);

  // Far beyond what the box shows, so it has to scroll.
  expect(await scrollTop(page)).toBe(0);
  // On a phone the tap above scrolled the page past the player's slider.
  await page.evaluate(() => window.scrollTo(0, 0));
  await dragPlaybackTo(page, 0.5);
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(500);
  await expect.poll(() => playingWordInView(page)).toBe(true);

  // Playing on by itself: the next segments are marked in turn, and in view.
  const start = (await playingSegment(page))!;
  await page.getByTestId("audio-play-button").click();
  await expect.poll(() => playingSegment(page), { timeout: 20_000 }).toBeGreaterThan(start + 1);
  await expect.poll(() => playingWordInView(page)).toBe(true);
  await expect(follow).toHaveAttribute("aria-pressed", "true");
});

test("scrolling away stops following until the reader goes back to playback", async ({ page }) => {
  const follow = page.getByRole("button", { name: "Follow playback" });
  await dragPlaybackTo(page, 0.5);
  await expect.poll(() => playingWordInView(page)).toBe(true);
  await page.getByTestId("audio-play-button").click();
  await expect.poll(() => playingSegment(page)).not.toBeNull();

  // Any scrolling the page did not start itself is the reader's.
  // Repeated, because one that meets a word change counts as the page's own.
  await expect(async () => {
    await box(page).evaluate((element) => element.scrollTo({ top: 0 }));
    await expect(follow).toHaveAttribute("aria-pressed", "false", { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  const position = (await playbackPosition(page))!;
  await expect
    .poll(() => playbackPosition(page), { timeout: 20_000 })
    .toBeGreaterThan(position + SEGMENT_SECONDS);
  expect(await scrollTop(page)).toBe(0);

  await page.getByRole("button", { name: "Back to playback" }).click();
  await expect(follow).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => playingWordInView(page)).toBe(true);
  expect(await scrollTop(page)).toBeGreaterThan(500);
});
