/**
 * A curator releases an event, and a listener gets it: in the list, by link,
 * as audio and in the bell. Before and after, the listener finds nothing.
 *
 * @tags @smoke
 */

import { randomInt } from "node:crypto";
import { test, expect } from "./helpers/base-test";
import {
  addUnpublishedRecording,
  devLogin,
  purgeRecording,
} from "./helpers/auth";
import {
  TEST_AUDIO_FILES,
  TEST_CATALOG_ID,
  TEST_EVENTS,
  TEST_LOCATIONS,
  URLS,
} from "./helpers/fixtures";

const EVENTS_API = `/api/catalogs/${TEST_CATALOG_ID}/events`;

const formatDate = (year: number, month: number, day: number) =>
  new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" }).format(
    new Date(year, month - 1, day)
  );

test.describe("Event release @smoke", () => {
  // Shared with events.spec.ts and notifications.spec.ts.
  test.describe.configure({ lock: "event-release" });

  test("listener gets an event when a curator releases it and loses it when unreleased", async ({
    page,
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "Desktop Chrome", "Desktop Chrome only");

    // The list tells events apart by date and place. A date of the last
    // century keeps this one below the seeded events, which other tests open
    // as the first in the list, and Location Y has no fixed event count.
    const [year, month, day] = [randomInt(1900, 2000), randomInt(1, 13), randomInt(1, 29)];
    const date = formatDate(year, month, day);
    const location = TEST_LOCATIONS[1];
    const title = `Release test ${Date.now()}-${randomInt(1_000_000)}`;
    const curatorContext = await browser.newContext();
    const hash = await addUnpublishedRecording(TEST_AUDIO_FILES[1].hash);
    let eventId: number | undefined;

    const seeded = TEST_EVENTS[0];
    const seededDate = formatDate(seeded.dateYear, seeded.dateMonth!, seeded.dateDay!);
    const inList = page.getByRole("link", { name: `${date} ${location}` });
    const heading = page.getByRole("heading", { level: 1, name: date });
    const expectHiddenFromListener = async () => {
      await page.goto(URLS.catalog);
      await expect(page.getByRole("link", { name: seededDate })).toBeVisible();
      await expect(inList).toHaveCount(0);
      await page.goto(URLS.event(eventId!));
      await expect(page.getByText("Event not found")).toBeVisible();
    };

    try {
      const curator = await curatorContext.newPage();
      await devLogin(curator, "curator");
      await devLogin(page, "listener");

      await curator.goto(URLS.catalogEvents);
      await curator.getByRole("button", { name: "Create Event" }).click();
      const dialog = curator.getByRole("dialog", { name: "Create Event" });
      await dialog.getByLabel("Location").selectOption({ label: location });
      await dialog.getByLabel("Year").fill(String(year));
      await dialog.getByLabel("Month").fill(String(month));
      await dialog.getByLabel("Day").fill(String(day));
      await dialog.getByLabel("Title (optional)").fill(title);
      const createResponse = curator.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === EVENTS_API
      );
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
      eventId = ((await (await createResponse).json()) as { id: number }).id;

      await curator.goto(`${URLS.event(eventId)}/edit`);
      const recordingRow = curator.getByRole("row", { name: hash });
      await recordingRow.getByRole("button", { name: "Attach" }).click();
      await recordingRow.getByRole("button", { name: "Set primary" }).click();
      await expect(curator.getByText("Primary recording updated")).toBeVisible();

      const audio = `/api/catalogs/${TEST_CATALOG_ID}/recordings/${hash}/audio`;
      await expectHiddenFromListener();
      expect((await page.request.get(audio)).status()).toBe(403);

      await curator.getByRole("button", { name: "Release", exact: true }).click();
      await curator
        .getByRole("alertdialog")
        .getByRole("button", { name: "Release" })
        .click();
      await expect(curator.getByRole("button", { name: "Unrelease" })).toBeVisible();

      await page.goto(URLS.catalog);
      await inList.click();
      await expect(page).toHaveURL(URLS.event(eventId));
      await expect(heading).toBeVisible();
      await page.getByTestId("audio-play-button").first().click();
      await expect
        .poll(() => page.locator("audio").evaluate((element: HTMLAudioElement) => element.currentTime))
        .toBeGreaterThan(1);

      await page.goto(URLS.catalog);
      await page.getByRole("button", { name: "Notifications" }).click();
      await page.getByRole("link", { name: title }).click();
      await expect(page).toHaveURL(URLS.event(eventId));
      await expect(heading).toBeVisible();

      // The recording stays published, so only the event is gone.
      await curator.getByRole("button", { name: "Unrelease" }).click();
      await expect(curator.getByRole("button", { name: "Release", exact: true })).toBeVisible();
      await expectHiddenFromListener();
    } finally {
      // Takes the notifications of every member with it.
      if (eventId) await curatorContext.request.delete(`${EVENTS_API}/${eventId}`);
      await purgeRecording(hash);
      await curatorContext.close();
    }
  });
});
