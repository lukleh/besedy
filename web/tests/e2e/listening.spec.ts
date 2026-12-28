/**
 * Listening journeys: a long recording, picking up on another device, a linked
 * passage and a search result. Progress belongs to a person, so every test
 * listens as somebody new and removes them afterwards.
 *
 * @tags @smoke
 */

import type { Locator, Page, Response } from "@playwright/test";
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
  waitForAudioLength,
  waitForPageReady,
} from "./helpers/navigation";
import { downloadButton, openCuttableServer } from "./helpers/offline";

const people: string[] = [];

async function newPerson(role: "listener" | "reader"): Promise<string> {
  const email = await createUser(role);
  people.push(email);
  return email;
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

  // iOS ends Safari's media process when it needs the memory, and WebKit then
  // reloads the audio by itself in a page that stays open. load() resets the
  // element the same way; `just device-check` ends the real process.
  test("the player keeps its place when the browser reloads the audio", async ({ page }) => {
    await loginAsEmail(page, await newPerson("listener"));
    await page.goto(URLS.recording(LONG_RECORDING.hash));
    await waitForPageReady(page);
    const play = page.getByTestId("audio-play-button");
    await play.click();
    await expectPlaybackAdvances(page);
    await dragPlaybackTo(page, 0.5);
    await expectPlaybackAdvances(page);
    await play.click();
    await expect(play).toHaveAttribute("aria-label", "Play");
    const stoppedAt = (await playbackPosition(page))!;

    const audio = page.locator("audio");
    const afterReset = await audio.evaluate((element: HTMLAudioElement) => {
      element.load();
      return element.currentTime;
    });
    expect(afterReset).toBe(0);

    await expect.poll(() => playbackPosition(page)).toBeCloseTo(stoppedAt, 0);
    const shown = page.getByRole("slider", { name: /playback progress/i });
    expect(Math.abs(Number(await shown.getAttribute("aria-valuenow")) - stoppedAt)).toBeLessThan(2);
    expect(await audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);

    // From 0:00 a skip would save 0:10 over the listener's place.
    await page.getByTestId("audio-skip-forward").click();
    await expect.poll(() => savedPosition(page, LONG_RECORDING.hash)).toBeCloseTo(stoppedAt + 10, 0);
    await play.click();
    await expectPlaybackAdvances(page);
  });

  test("the progress bar shows the saved place while the audio is still loading", async ({
    browser,
  }) => {
    // In WebKit a page's requests bypass page.route once a service worker controls it.
    const context = await browser.newContext({ serviceWorkers: "block" });
    await waitForAudioLength(context);
    const page = await context.newPage();
    await loginAsEmail(page, await newPerson("listener"));
    await page.goto(URLS.recording(LONG_RECORDING.hash));
    await waitForPageReady(page);
    await dragPlaybackTo(page, 0.5);
    const stoppedAt = (await playbackPosition(page))!;
    await expect.poll(() => savedPosition(page, LONG_RECORDING.hash)).toBeCloseTo(stoppedAt, 0);

    // A slow connection: everything but the audio arrives.
    let deliver = () => {};
    const delivered = new Promise<void>((resolve) => (deliver = resolve));
    await page.route(/\/audio(\?|$)/, async (route) => {
      await delivered;
      await route.continue();
    });
    await page.reload();
    const bar = page.getByRole("slider", { name: /playback progress/i });
    const share = async () =>
      Number(await bar.getAttribute("aria-valuenow")) /
      Number(await bar.getAttribute("aria-valuemax"));
    await expect.poll(share).toBeCloseTo(0.5, 1);
    expect(
      await page.locator("audio").evaluate((audio: HTMLAudioElement) => audio.readyState)
    ).toBe(0);

    // The audio then starts from the place the bar showed.
    deliver();
    await page.getByTestId("audio-play-button").click();
    await expectPlaybackAdvances(page);
    expect(await playbackPosition(page)).toBeGreaterThan(stoppedAt - 2);
    await context.close();
  });

  test("while the audio loads, the last place chosen decides whether it plays", async ({
    browser,
  }) => {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await waitForAudioLength(context);
    const page = await context.newPage();
    await loginAsEmail(page, await newPerson("reader"));
    await page.goto(URLS.recording(LONG_RECORDING.hash));
    await waitForPageReady(page);
    // Every segment of the transcript is five seconds long.
    const goToSegment = (index: number) =>
      page
        .locator(`[data-segment-index="${index}"]`)
        .getByRole("button", { name: /^Seek to/ })
        .click();
    await goToSegment(4);
    await expect.poll(() => playbackPosition(page)).toBe(20);
    await page.getByTestId("audio-bookmark").filter({ visible: true }).click();
    await page.getByTestId("bookmark-save").click();
    const bookmark = page.getByTestId("bookmark-item").getByTestId("bookmark-seek");
    await expect(bookmark).toHaveText("00:00:20");

    let deliver = () => {};
    let delivered = Promise.resolve();
    await page.route(/\/audio(\?|$)/, async (route) => {
      await delivered;
      await route.continue();
    });
    const reloadWithoutAudio = async () => {
      delivered = new Promise<void>((resolve) => (deliver = resolve));
      await page.reload();
      await expect(bookmark).toBeVisible();
      await expect(page.locator('[data-segment-index="6"]')).toBeVisible();
    };

    // A bookmark plays, a time in the transcript only goes there.
    await reloadWithoutAudio();
    await bookmark.click();
    await goToSegment(6);
    deliver();
    await expect.poll(() => playbackPosition(page)).toBe(30);
    await page.waitForTimeout(1_500);
    expect(await playbackPosition(page)).toBe(30);

    await reloadWithoutAudio();
    await goToSegment(6);
    await bookmark.click();
    deliver();
    await expect.poll(() => playbackPosition(page)).toBeGreaterThan(20.5);
    expect(await playbackPosition(page)).toBeLessThan(29);
    await context.close();
  });

  test("an iPhone keeps the AAC copy when a request fails after a reconnect", async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== "webkit", "Other browsers play the WebM from the start");
    // In WebKit a page's requests bypass page.route once a service worker controls it.
    const context = await browser.newContext({ serviceWorkers: "block" });
    await waitForAudioLength(context);
    const page = await context.newPage();
    await loginAsEmail(page, await newPerson("listener"));
    await page.goto(URLS.recording(LONG_RECORDING.hash));
    await waitForPageReady(page);
    await dragPlaybackTo(page, 0.5);
    const audio = page.locator("audio");
    const source = () => audio.evaluate((element: HTMLAudioElement) => element.currentSrc);
    const before = await source();
    expect(new URL(before).searchParams.get("format")).toBe("aac");
    const stoppedAt = (await playbackPosition(page))!;

    await page.route("**/audio/sources", (route) => route.fulfill({ status: 503 }));
    const failed = page.waitForResponse(
      (response) => response.url().endsWith("/audio/sources") && response.status() === 503
    );
    await context.setOffline(true);
    await context.setOffline(false);
    await failed;

    await page.getByTestId("audio-play-button").click();
    await expectPlaybackAdvances(page);
    expect(await source()).toBe(before);
    expect(await playbackPosition(page)).toBeGreaterThan(stoppedAt);
    await context.close();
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

/**
 * Wait until the audio knows its length; a seek before that would be dropped.
 * A first visit can take a while on a busy machine.
 */
async function expectAudioLength(audio: Locator): Promise<void> {
  await expect
    .poll(
      () =>
        audio.evaluate(
          (element: HTMLAudioElement) => element.readyState > 0 && Number.isFinite(element.duration)
        ),
      { timeout: 30_000 }
    )
    .toBe(true);
}

// Not a smoke test: Chromium needs half a minute here.
/**
 * Presses Play near the end of a recording that has no connection, and waits
 * until the player gives up. Returns the position it asked for.
 */
async function playUntilGivenUp(
  page: Page,
  server: Awaited<ReturnType<typeof openCuttableServer>>
): Promise<number> {
  // The player retries for minutes before it gives up; the test skips them.
  await page.clock.install();
  await page.goto(server.url + URLS.recording(LONG_RECORDING.hash));
  await waitForPageReady(page);
  const play = page.getByTestId("audio-play-button");
  const audio = page.locator("audio");
  const position = LONG_RECORDING.duration * 0.9;
  await expectAudioLength(audio);

  // Before playing, which would load the whole recording at once here, and
  // past what the browser has loaded by now.
  await server.cut();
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
  return position;
}

test("Play works again after the player gave up on a lost connection", async ({
  page,
  baseURL,
}, testInfo) => {
  test.skip(testInfo.project.name === "Pixel 7", "Slow, and the same engine as Desktop Chrome");
  test.setTimeout(150_000);
  await loginAsEmail(page, await newPerson("listener"));
  const server = await openCuttableServer(baseURL!);
  try {
    const position = await playUntilGivenUp(page, server);
    await server.restore();
    await page.getByTestId("audio-play-button").click();
    await expect
      .poll(() => playbackPosition(page), { timeout: 15_000 })
      .toBeGreaterThan(position - 5);
    await expectPlaybackAdvances(page);
  } finally {
    await server.cut();
  }
});

test("a download that finishes after the player gave up waits for Play", async ({
  page,
  baseURL,
}, testInfo) => {
  test.skip(testInfo.project.name === "Pixel 7", "Slow, and the same engine as Desktop Chrome");
  test.setTimeout(150_000);
  await loginAsEmail(page, await newPerson("listener"));
  const server = await openCuttableServer(baseURL!);
  try {
    const position = (await playUntilGivenUp(page, server)) - 10;
    await page.getByTestId("audio-skip-backward").click();
    await server.restore();
    const audio = page.locator("audio");
    // Chromium and WebKit both report every start, however short.
    await audio.evaluate((element: HTMLAudioElement) => {
      element.addEventListener("play", () => element.setAttribute("data-started", ""));
    });
    const download = downloadButton(page);
    await expect(async () => {
      // A request that still meets the lost connection pauses the download
      // until the listener taps again.
      const status = await download.getAttribute("data-status");
      if (status === "none" || status === "paused") await download.click();
      await expect(download).toHaveAttribute("data-status", "complete", { timeout: 5_000 });
    }).toPass({ timeout: 60_000 });
    await expect
      .poll(() =>
        audio.evaluate(
          (element: HTMLAudioElement) =>
            /[?&]local=1(&|$)/.test(element.currentSrc) && element.readyState > 1
        )
      )
      .toBe(true);
    await page.waitForTimeout(1_000);
    await expect(audio).not.toHaveAttribute("data-started");
    const shown = (await playbackPosition(page)) ?? 0;
    expect(Math.abs(shown - position), `at ${shown} s instead of ${position} s`).toBeLessThan(2);

    await page.getByTestId("audio-play-button").click();
    await expectPlaybackAdvances(page);
  } finally {
    await server.cut();
  }
});

for (const pausedMeanwhile of [false, true]) {
  test(`playback that a lost connection stopped ${
    pausedMeanwhile ? "stays paused after a pause meanwhile" : "goes on when it is back"
  }`, async ({ page, baseURL, browserName }, testInfo) => {
    test.skip(testInfo.project.name === "Pixel 7", "Slow, and the same engine as Desktop Chrome");
    test.skip(
      pausedMeanwhile && browserName !== "webkit",
      "Only WebKit leaves the audio unpaused, so that something can still pause it"
    );
    test.setTimeout(120_000);
    await loginAsEmail(page, await newPerson("listener"));
    const server = await openCuttableServer(baseURL!);
    try {
      await page.goto(server.url + URLS.recording(LONG_RECORDING.hash));
      await waitForPageReady(page);
      const play = page.getByTestId("audio-play-button");
      const audio = page.locator("audio");
      await expectAudioLength(audio);

      // The beginning is loaded and plays; the place it then goes to is not.
      await server.cut();
      await play.click();
      await expect(play).toHaveAttribute("aria-label", "Pause");
      const position = LONG_RECORDING.duration * 0.9;
      await audio.evaluate(
        (element: HTMLAudioElement, { time, pause }) =>
          new Promise<void>((resolve) => {
            element.addEventListener(
              "error",
              () =>
                setTimeout(() => {
                  // Like a phone call or another app, before the first retry.
                  if (pause) element.pause();
                  resolve();
                }, 100),
              { once: true }
            );
            element.currentTime = time;
          }),
        { time: position, pause: pausedMeanwhile }
      );
      await expect(play).toHaveAttribute("aria-label", /reconnecting/i);
      await server.restore();

      await expect(play).toHaveAttribute("aria-label", pausedMeanwhile ? "Play" : "Pause", {
        timeout: 30_000,
      });
      if (pausedMeanwhile) {
        await page.waitForTimeout(1_500);
        expect(await audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
        expect(await playbackPosition(page)).toBeCloseTo(position, 0);
      } else {
        await expectPlaybackAdvances(page);
        expect(await playbackPosition(page)).toBeGreaterThanOrEqual(position);
      }
    } finally {
      await server.cut();
    }
  });
}

for (const pausedBy of ["something outside the page", "the lock screen"]) {
  test(`a pause by ${pausedBy} while the player reconnects stays a pause`, async ({
    page,
    baseURL,
    browserName,
  }) => {
    test.skip(browserName !== "webkit", "Only WebKit drops the audio of an open page by itself");
    // The player is connected again once the audio can play or is playing.
    // Browsers report that right after the start, so hold it back to pause in
    // between.
    await page.addInitScript(() => {
      const test = window as unknown as {
        holdCanPlay: boolean;
        lockScreenPause?: (() => void) | null;
      };
      test.holdCanPlay = false;
      for (const type of ["canplay", "playing"]) {
        window.addEventListener(
          type,
          (event) => {
            if (test.holdCanPlay) event.stopImmediatePropagation();
          },
          true
        );
      }
      const setActionHandler = MediaSession.prototype.setActionHandler;
      MediaSession.prototype.setActionHandler = function (action, handler) {
        if (action === "pause") test.lockScreenPause = handler as (() => void) | null;
        setActionHandler.call(this, action, handler);
      };
    });
    await loginAsEmail(page, await newPerson("listener"));
    const server = await openCuttableServer(baseURL!);
    try {
      await page.goto(server.url + URLS.recording(LONG_RECORDING.hash));
      await waitForPageReady(page);
      await dragPlaybackTo(page, 0.5);
      const position = (await playbackPosition(page))!;
      const play = page.getByTestId("audio-play-button");
      const audio = page.locator("audio");

      // iOS drops the audio while there is no connection, and the listener
      // presses Play. Playback then starts before the audio can play on.
      await server.cut();
      await audio.evaluate((element: HTMLAudioElement) => {
        (window as unknown as { holdCanPlay: boolean }).holdCanPlay = true;
        element.load();
      });
      await play.click();
      await expect(play).toHaveAttribute("aria-label", /reconnecting/i);
      await server.restore();
      await expect
        .poll(
          () => audio.evaluate((element: HTMLAudioElement) => !element.error && !element.paused && element.currentTime),
          { timeout: 30_000 }
        )
        .toBeGreaterThan(position - 1);
      await expect(play).toHaveAttribute("aria-label", /reconnecting/i);

      await audio.evaluate((element: HTMLAudioElement, lockScreen) => {
        const test = window as unknown as { holdCanPlay: boolean; lockScreenPause: () => void };
        if (lockScreen) test.lockScreenPause();
        else element.pause();
      }, pausedBy === "the lock screen");
      await page.waitForTimeout(500);
      await audio.evaluate((element: HTMLAudioElement) => {
        (window as unknown as { holdCanPlay: boolean }).holdCanPlay = false;
        element.dispatchEvent(new Event("canplay"));
      });
      await expect(play).toHaveAttribute("aria-label", "Play");
      await page.waitForTimeout(1_500);
      expect(await audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
      expect(await playbackPosition(page)).toBeGreaterThan(position - 1);
      expect(await playbackPosition(page)).toBeLessThan(position + 10);
    } finally {
      await server.cut();
    }
  });
}
