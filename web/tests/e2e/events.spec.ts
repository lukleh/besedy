/**
 * Event catalog E2E tests.
 *
 * Covers admin events UI, access gating, and core mutation workflows.
 */

import { test, expect } from "./helpers/base-test";
import type { APIRequestContext } from "@playwright/test";
import {
  addUnpublishedRecording,
  devLogin,
  loginAs,
  purgeRecording,
  resetEventReleaseState,
} from "./helpers/auth";
import {
  TEST_AUDIO_FILES,
  TEST_EVENTS,
  TEST_CATALOG_ID,
  URLS,
} from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";

interface EventListItem {
  id: number;
  title: string | null;
}

const formatSeededDate = (spec: (typeof TEST_EVENTS)[number]): string =>
  new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(
    new Date(spec.dateYear, (spec.dateMonth ?? 1) - 1, spec.dateDay ?? 1)
  );

async function getEventIdByTitle(
  request: APIRequestContext,
  title: string
): Promise<number> {
  const params = new URLSearchParams({
    search: title,
    limit: "50",
  });
  const response = await request.get(
    `/api/catalogs/${TEST_CATALOG_ID}/events?${params.toString()}`
  );
  expect(response.ok()).toBeTruthy();

  const body = (await response.json()) as { events: EventListItem[] };
  const event = body.events.find((item) => item.title === title);
  if (!event) {
    throw new Error(`Seeded event not found by title: ${title}`);
  }
  return event.id;
}

test.describe("Event Catalog", () => {
  // A release notifies every member, which notifications.spec.ts counts, and one
  // test fills the list that release-visibility.spec.ts picks a recording from.
  test.describe.configure({ mode: "serial", lock: "event-release" });

  test("admin can switch catalog tabs while viewer stays on events", async ({
    page,
  }) => {
    await loginAs(page, "admin");
    await page.goto(URLS.catalog);
    await waitForPageReady(page);

    await expect(page.getByRole("tab", { name: "Events" })).toBeVisible({
      timeout: 10000,
    });

    await loginAs(page, "reader");
    await page.goto(URLS.catalog);
    await waitForPageReady(page);

    await expect(page.getByRole("tab", { name: "Events" })).toHaveCount(0);
  });

  test("tablet search stays usable when the padded catalog switches to cards", async ({ page }) => {
    await loginAs(page, "reader");
    for (const width of [768, 800, 815, 816]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByTestId("catalog-rag-search-input")).toBeVisible();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("mobile-rag-search-button").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("catalog-rag-search-input")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Search", exact: true })).toBeVisible();
  });

  test("viewer lands on events view but cannot create events", async ({
    page,
  }) => {
    // Viewers default to the events view
    // without a tab switcher (tabs require canEdit). Verify the events list
    // loads and the Create Event control is absent.
    await loginAs(page, "reader");
    await page.goto(URLS.catalog);
    await waitForPageReady(page);

    await expect(page.getByText(/\d+ events/i).first()).toBeVisible({
      timeout: 10000,
    });
    await expect(
      page.getByRole("button", { name: "Create Event" })
    ).toHaveCount(0);
  });

  test("curator can create an event", async ({ page }) => {
    await loginAs(page, "curator");
    await page.goto(URLS.catalog);
    await waitForPageReady(page);

    // The page asks when a place already has an event on that day, so another
    // device or an interrupted run must not share the date.
    const day = 1 + Math.floor(Math.random() * 28);
    const year = 1900 + Math.floor(Math.random() * 60);
    const title = `Created in the browser ${Date.now()}`;
    await page.getByRole("button", { name: "Create Event" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Location").selectOption({ index: 1 });
    await dialog.getByLabel("Year").fill(String(year));
    await dialog.getByLabel("Month").fill("5");
    await dialog.getByLabel("Day").fill(String(day));
    await dialog.getByLabel(/title/i).fill(title);
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(page.getByText("Event created", { exact: true }).first()).toBeVisible();

    const eventId = await getEventIdByTitle(page.request, title);
    try {
      await page.goto(`/catalog/${TEST_CATALOG_ID}/event/${eventId}`);
      await waitForPageReady(page);
      await expect(
        page.getByRole("heading", { name: `May ${day}, ${year}` })
      ).toBeVisible();
      await expect(page.getByText(title)).toBeVisible();
      await expect(page.getByText("Unreleased")).toBeVisible();
    } finally {
      const removed = await page.request.delete(
        `/api/catalogs/${TEST_CATALOG_ID}/events/${eventId}`
      );
      expect(removed.ok()).toBeTruthy();
    }
  });

  test("events tab lists seeded events", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto(URLS.catalogEvents);
    await waitForPageReady(page);

    await expect(page.getByRole("tab", { name: "Events" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(
      page.getByRole("button", { name: "Create Event" })
    ).toBeVisible({
      timeout: 10000,
    });
    // The events list identifies events by date + location; titles are not
    // rendered in the list. The list is duplicated in DOM for desktop/mobile
    // layouts (container-query toggled), so pick the visible copy.
    const firstDate = formatSeededDate(TEST_EVENTS[0]);
    const secondDate = formatSeededDate(TEST_EVENTS[1]);
    await expect(
      page.getByText(firstDate).filter({ visible: true }).first()
    ).toBeVisible({ timeout: 10000 });
    await expect(
      page.getByText(secondDate).filter({ visible: true }).first()
    ).toBeVisible({ timeout: 10000 });
  });

  test("event detail shows primary section and edit link", async ({ page }) => {
    await devLogin(page, "admin");
    const event = TEST_EVENTS[0];
    const eventId = await getEventIdByTitle(page.request, event.title);

    await page.goto(URLS.event(eventId));
    await waitForPageReady(page);

    // The event page shows the primary recording under a heading made of the
    // event's date and location (joined by a dot except on phones); the event
    // title is not rendered there. Verify the heading, and that the edit menu
    // leads to the editor.
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: new RegExp(`^${formatSeededDate(event)}.*${event.location}$`),
      })
    ).toBeVisible({ timeout: 10000 });
    await page
      .getByRole("button", { name: /edit event/i })
      .filter({ visible: true })
      .click();
    // A dropdown item on desktop, a plain link in the mobile drawer.
    const eventDetailsEntry = page
      .getByRole("menuitem", { name: /event details/i })
      .or(page.getByRole("link", { name: /event details/i }))
      .filter({ visible: true });
    await expect(eventDetailsEntry).toHaveAttribute(
      "href",
      `/catalog/${TEST_CATALOG_ID}/event/${eventId}/edit`,
      { timeout: 10000 }
    );
  });

  test("events tab selection persists after reload", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto(URLS.catalog);
    await waitForPageReady(page);

    await page.getByRole("tab", { name: "Events" }).click();
    await expect(page.getByRole("tab", { name: "Events" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    // The tab is selected before the address changes. Reloading in between cuts
    // off the router's response, an uncaught page error in WebKit.
    await expect(page).toHaveURL(/[?&]tab=events/);

    await page.reload();
    await waitForPageReady(page);

    await expect(page.getByRole("tab", { name: "Events" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(
      page.getByRole("button", { name: "Create Event" })
    ).toBeVisible({
      timeout: 10000,
    });
  });

  test("admin can attach and detach an unassigned recording", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "Desktop Chrome",
      "Mutation test runs only on Desktop Chrome to avoid parallel DB races"
    );

    await devLogin(page, "admin");

    // All seeded audio files are now attached to events (ab00003cab and
    // ab00004dab were added to "Archive Evening" for notification coverage),
    // so there are no unassigned recordings out of the box. Detach one via
    // the API first so the UI has something to re-attach.
    const cabinetEventId = await getEventIdByTitle(
      page.request,
      TEST_EVENTS[2].title
    );
    const targetEventId = await getEventIdByTitle(
      page.request,
      TEST_EVENTS[1].title
    );
    const unassignedHash = TEST_AUDIO_FILES[2].hash;
    const preDetach = await page.request.delete(
      `/api/catalogs/${TEST_CATALOG_ID}/events/${cabinetEventId}/recordings/${unassignedHash}`
    );
    // 404 is fine on re-runs where a prior run already detached it.
    expect([200, 204, 404]).toContain(preDetach.status());

    await page.goto(`/catalog/${TEST_CATALOG_ID}/event/${targetEventId}/edit`);
    await waitForPageReady(page);

    const hashRows = page.locator("tbody tr", { hasText: unassignedHash });
    const attachRow = hashRows
      .filter({ has: page.locator("button", { hasText: /^Attach$/ }) })
      .first();
    await expect(attachRow).toBeVisible({ timeout: 10000 });

    await attachRow.getByRole("button", { name: /^Attach$/ }).click();
    await expect(page.getByText("Recording attached")).toBeVisible({
      timeout: 10000,
    });

    const attachedRow = hashRows
      .filter({ has: page.locator("button", { hasText: /^Detach$/ }) })
      .first();
    await expect(attachedRow).toBeVisible({ timeout: 10000 });

    await attachedRow.getByRole("button", { name: "Detach" }).click();
    await expect(page.getByText("Recording detached")).toBeVisible({
      timeout: 10000,
    });
    await expect(
      hashRows.filter({ has: page.locator("button", { hasText: /^Detach$/ }) })
    ).toHaveCount(0);
  });

  test("recordings beyond the first page can be reached when attaching", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "Desktop Chrome",
      "The other devices would add their recordings to the same list"
    );
    // One more than fits on a page. Undated recordings come last, by hash.
    const hashes: string[] = [];
    try {
      for (let i = 0; i < 26; i++) {
        hashes.push(await addUnpublishedRecording(TEST_AUDIO_FILES[0].hash));
      }
      const last = page.getByRole("link", { name: hashes.toSorted().at(-1) });

      await devLogin(page, "admin");
      const eventId = await getEventIdByTitle(page.request, TEST_EVENTS[1].title);
      await page.goto(`/catalog/${TEST_CATALOG_ID}/event/${eventId}/edit`);
      await waitForPageReady(page);
      await expect(page.getByRole("button", { name: "Attach" })).toHaveCount(25);
      await expect(last).toHaveCount(0);

      await page.getByRole("button", { name: "Next" }).click();
      await expect(last).toBeVisible();
    } finally {
      await Promise.all(hashes.map(purgeRecording));
    }
  });

  test("the events list says when an event has no primary recording", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "Desktop Chrome",
      "Only a wide list shows the primary recording"
    );
    const event = TEST_EVENTS[1];
    await resetEventReleaseState(TEST_CATALOG_ID, event.title);
    await loginAs(page, "admin");
    await page.goto(URLS.catalogEvents);
    await waitForPageReady(page);

    const row = (spec: (typeof TEST_EVENTS)[number]) =>
      page.getByRole("row", { name: formatSeededDate(spec) });
    await expect(row(event)).toContainText("Missing primary");
    await expect(row(TEST_EVENTS[0])).not.toContainText("Missing primary");
  });

  test("release is blocked without primary, then succeeds after setting primary", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "Desktop Chrome",
      "Mutation test runs only on Desktop Chrome to avoid parallel DB races"
    );

    // Reset the event to a deterministic state (unreleased, no primary)
    // before logging in, in case a prior run left it released with a primary
    // set — which would make the "Release" button absent on the next run.
    await resetEventReleaseState(TEST_CATALOG_ID, TEST_EVENTS[1].title);

    await devLogin(page, "admin");
    const eventId = await getEventIdByTitle(page.request, TEST_EVENTS[1].title);
    const primaryHash = TEST_AUDIO_FILES[1].hash;

    // Release controls and attach/primary UI live on the event editor page.
    await page.goto(`/catalog/${TEST_CATALOG_ID}/event/${eventId}/edit`);
    await waitForPageReady(page);

    const releaseButton = page.getByRole("button", { name: "Release" });
    await expect(releaseButton).toBeVisible({ timeout: 10000 });
    await releaseButton.click();
    // The first release notifies listeners, so it asks first.
    const confirmRelease = page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Release" });
    await confirmRelease.click();

    await expect(
      page.getByText(
        /cannot be released without exactly one primary recording/i
      )
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("Unreleased")).toBeVisible({ timeout: 10000 });

    // The recordings table identifies rows by hash; recording titles are
    // not rendered here. Find the seeded recording row by its audio hash.
    const primaryRow = page
      .locator("tbody tr", { hasText: primaryHash })
      .first();
    await primaryRow.getByRole("button", { name: "Set primary" }).click();
    await expect(page.getByText("Primary recording updated")).toBeVisible({
      timeout: 10000,
    });

    await page.getByRole("button", { name: "Release" }).click();
    await confirmRelease.click();
    await expect(page.getByText("Event released")).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByRole("button", { name: "Unrelease" })).toBeVisible({
      timeout: 10000,
    });
  });

  test("unassigned endpoint returns a well-formed entry list", async ({
    page,
  }) => {
    await devLogin(page, "admin");
    const response = await page.request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/events/unassigned?limit=200`
    );
    expect(response.ok()).toBeTruthy();

    // All seeded recordings are attached to events by default, so the list
    // can legitimately be empty. Assert the shape rather than specific
    // hashes — those are exercised by the attach/detach UI test.
    const body = (await response.json()) as {
      entries: Array<{ audioHash: string }>;
    };
    expect(Array.isArray(body.entries)).toBe(true);
    for (const entry of body.entries) {
      expect(typeof entry.audioHash).toBe("string");
      expect(entry.audioHash).toHaveLength(64);
    }
  });
});
