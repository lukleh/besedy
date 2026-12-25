/**
 * Listening journeys: a long recording, picking up on another device, a linked
 * passage and a search result. Progress belongs to a person, so every test
 * listens as somebody new and removes them afterwards.
 *
 * @tags @smoke
 */

import type { BrowserContext, Page, Response } from "@playwright/test";
import { AUDIO_CHUNK_SIZE } from "../../src/lib/offline/audio-cache-format";
import { test, expect } from "./helpers/base-test";
import { createUser, deleteUser, loginAsEmail } from "./helpers/auth";
import {
  LONG_RECORDING,
  TEST_AUDIO_FILES,
  TEST_CATALOG_ID,
  TEST_EVENTS,
  URLS,
} from "./helpers/fixtures";
import {
  dragPlaybackTo,
  expectPlaybackAdvances,
  isAudioResponse,
  playbackPosition,
  waitForPageReady,
} from "./helpers/navigation";
import { openCuttableServer } from "./helpers/offline";

const people: string[] = [];

async function newPerson(role: "listener" | "reader"): Promise<string> {
  const email = await createUser(role);
  people.push(email);
  return email;
}

/**
 * On a busy machine Playwright's Linux WebKit sometimes reports audio as loaded
 * before it knows the length, and a seek at that moment lands at 0:00. A bare
 * audio element does the same, so hold that event back until the length is known.
 */
async function waitForAudioLength(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    window.addEventListener(
      "loadedmetadata",
      (event) => {
        const audio = event.target as HTMLAudioElement;
        if (audio.duration !== Infinity) return;
        event.stopImmediatePropagation();
        const timer = setInterval(() => {
          if (audio.duration === Infinity) return;
          clearInterval(timer);
          audio.dispatchEvent(new Event("loadedmetadata"));
        }, 20);
      },
      true
    );
  });
}

test.beforeEach(({ context }) => waitForAudioLength(context));

test.afterEach(async () => {
  await Promise.all(people.splice(0).map(deleteUser));
});

/** The position the server holds for the signed-in person. */
async function savedPosition(page: Page, hash: string): Promise<number | null> {
  const response = await page.request.get(
    `/api/catalogs/${TEST_CATALOG_ID}/recordings/${hash}/progress`
  );
  expect(response.ok()).toBe(true);
  const { progress } = (await response.json()) as {
    progress: { positionSec: number } | null;
  };
  return progress?.positionSec ?? null;
}

test.describe("Listening @smoke", () => {
  test("a long recording streams in the device's format and plays on near its end", async ({
    page,
    browserName,
  }) => {
    const audioResponses: Response[] = [];
    page.on("response", (response) => {
      if (isAudioResponse(response)) audioResponses.push(response);
    });
    await loginAsEmail(page, await newPerson("listener"));
    await page.goto(URLS.recording(LONG_RECORDING.hash));
    await waitForPageReady(page);

    await page.getByTestId("audio-play-button").click();
    await expectPlaybackAdvances(page);
    await dragPlaybackTo(page, 0.9);
    await expectPlaybackAdvances(page);

    // iPhones cannot stream the WebM copy and get AAC instead.
    const [format, contentType] =
      browserName === "webkit" ? ["aac", "audio/mp4"] : [null, "audio/webm"];
    expect(audioResponses.length).toBeGreaterThan(0);
    for (const response of audioResponses) {
      expect(new URL(response.url()).searchParams.get("format")).toBe(format);
      expect(response.headers()["content-type"]).toBe(contentType);
    }
    // The fixture has to stay long enough to fill more than two download chunks.
    const firstByte = await page.request.get(audioResponses[0].url(), {
      headers: { Range: "bytes=0-0" },
    });
    const size = Number(firstByte.headers()["content-range"].split("/")[1]);
    expect(size).toBeGreaterThan(2 * AUDIO_CHUNK_SIZE);
  });

  test("a talk resumes on another device and ends up listened, for that person only", async ({
    page,
    browser,
  }) => {
    const { primaryRecording } = TEST_EVENTS[0];
    const recording = TEST_AUDIO_FILES.find((file) => file.shortHash === primaryRecording)!;
    const listener = await newPerson("listener");
    const inList = (device: Page) =>
      device
        .locator("tbody tr, [data-testid^='event-card-']")
        .filter({ hasText: "Mar 15, 2024", visible: true });

    // The first device plays a part of the talk and saves where it stopped.
    await loginAsEmail(page, listener);
    await inList(page).click();
    await waitForPageReady(page);
    await page.getByTestId("audio-play-button").click();
    await expectPlaybackAdvances(page);
    await page.getByTestId("audio-skip-forward").click();
    await expectPlaybackAdvances(page);
    await page.getByTestId("audio-play-button").click();
    await expect(page.getByTestId("audio-play-button")).toHaveAttribute("aria-label", /play/i);
    const stoppedAt = (await playbackPosition(page))!;
    expect(stoppedAt).toBeGreaterThan(11);
    await expect.poll(() => savedPosition(page, recording.hash)).toBeCloseTo(stoppedAt, 0);

    // The second one starts with empty storage: it knows only what the server does.
    const otherDevice = await browser.newContext();
    await waitForAudioLength(otherDevice);
    const otherPage = await otherDevice.newPage();
    await loginAsEmail(otherPage, listener);
    await expect(inList(otherPage).getByLabel(/^\d+% listened$/)).toBeVisible();
    await inList(otherPage).click();
    await waitForPageReady(otherPage);
    await expect.poll(() => playbackPosition(otherPage)).toBeCloseTo(stoppedAt, 0);
    await otherPage.getByTestId("audio-play-button").click();
    await expectPlaybackAdvances(otherPage);

    // Finishing the talk marks it in the list.
    await dragPlaybackTo(otherPage, 0.95);
    await expect
      .poll(() => otherPage.locator("audio").evaluate((audio: HTMLAudioElement) => audio.ended), {
        timeout: 15_000,
      })
      .toBe(true);
    await otherPage.getByTestId("header-back").click();
    await expect(inList(otherPage).getByLabel("Listened", { exact: true })).toBeVisible();
    await otherDevice.close();

    // Somebody else has not heard any of it.
    await loginAsEmail(page, await newPerson("listener"));
    await expect(inList(page)).toBeVisible();
    await expect(inList(page).getByLabel(/listened/i)).toHaveCount(0);
  });

  test("a linked passage plays only that passage and opening it keeps the saved position", async ({
    page,
  }) => {
    const recordingUrl = URLS.recording(LONG_RECORDING.hash);
    const passageUrl = `${recordingUrl}?seek=300&end=304`;
    await loginAsEmail(page, await newPerson("listener"));
    await page.goto(recordingUrl);
    await waitForPageReady(page);
    await page.getByTestId("audio-skip-forward").click();
    await expect.poll(() => savedPosition(page, LONG_RECORDING.hash)).toBe(10);

    // Looking at the passage is not listening: the talk still resumes at 10 s.
    await page.goto(passageUrl);
    await waitForPageReady(page);
    await expect.poll(() => playbackPosition(page)).toBe(300);
    await page.goto(recordingUrl);
    await waitForPageReady(page);
    await expect.poll(() => playbackPosition(page)).toBe(10);
    expect(await savedPosition(page, LONG_RECORDING.hash)).toBe(10);

    await page.goto(passageUrl);
    await waitForPageReady(page);
    await page.getByTestId("audio-play-button").click();
    await expect.poll(() => playbackPosition(page)).toBeGreaterThan(301);
    const audio = page.locator("audio");
    // The player stops by moving to the end, which can outlast the pause.
    await expect
      .poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused && !element.seeking), { timeout: 15_000 })
      .toBe(true);
    const stoppedAt = await playbackPosition(page);
    expect(stoppedAt).toBeGreaterThanOrEqual(304);
    expect(stoppedAt).toBeLessThan(305);
  });

  test("a reader finds a passage by search, plays it and returns to the results", async ({
    page,
    isMobile,
  }) => {
    await loginAsEmail(page, await newPerson("reader"));

    // Phones search in an overlay, wide screens in the page.
    if (isMobile) await page.getByTestId("mobile-rag-search-button").click();
    const input = page.getByTestId("catalog-rag-search-input");
    // The search service of the test stack (rag-mock) answers this query.
    await input.fill("Besedy MCP deterministic search");
    await input.press("Enter");

    const passage = page.getByText("Deterministic Besedy MCP search evidence.");
    const dateAndPlace = page.getByText("Mar 15, 2024 · Location X");
    await expect(passage).toBeVisible();
    await expect(dateAndPlace).toBeVisible();
    await page.getByRole("button", { name: "Open at 00:00:05" }).click();

    await expect(page).toHaveURL(new RegExp(`/recording/${TEST_AUDIO_FILES[4].hash}`));
    await waitForPageReady(page);
    await expect.poll(() => playbackPosition(page)).toBe(5);
    await page.getByTestId("audio-play-button").click();
    await expectPlaybackAdvances(page);

    await page.getByTestId("header-back").click();
    await expect(input).toHaveValue("Besedy MCP deterministic search");
    await expect(passage).toBeVisible();
    await expect(dateAndPlace).toBeVisible();
  });
});

// Not a smoke test: Chromium needs half a minute here.
test("Play works again after the player gave up on a lost connection", async ({
  page,
  baseURL,
}, testInfo) => {
  test.skip(testInfo.project.name === "Pixel 7", "Slow, and the same engine as Desktop Chrome");
  test.setTimeout(150_000);
  await loginAsEmail(page, await newPerson("listener"));
  const server = await openCuttableServer(baseURL!);
  try {
    // The player retries for minutes before it gives up; the test skips them.
    await page.clock.install();
    await page.goto(server.url + URLS.recording(LONG_RECORDING.hash));
    await waitForPageReady(page);
    const play = page.getByTestId("audio-play-button");
    const audio = page.locator("audio");
    await expect
      .poll(() => audio.evaluate((element: HTMLAudioElement) => element.readyState))
      .toBeGreaterThan(0);

    // Before playing, which would load the whole recording at once here, and
    // past what the browser has loaded by now.
    await server.cut();
    const position = LONG_RECORDING.duration * 0.9;
    await audio.evaluate((element: HTMLAudioElement, time) => {
      element.currentTime = time;
    }, position);
    await play.click();
    // Chromium tries by itself for almost half a minute before it reports it.
    await expect(play).toHaveAttribute("aria-label", /reconnecting/i, { timeout: 60_000 });
    await expect(async () => {
      await page.clock.fastForward(30_000);
      await expect(play).toHaveAttribute("aria-label", "Play", { timeout: 500 });
    }).toPass({ timeout: 45_000 });

    await server.restore();
    await play.click();
    await expect
      .poll(() => playbackPosition(page), { timeout: 15_000 })
      .toBeGreaterThan(position - 5);
    await expectPlaybackAdvances(page);
  } finally {
    await server.cut();
  }
});
