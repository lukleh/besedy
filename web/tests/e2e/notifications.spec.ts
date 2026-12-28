/**
 * E2E tests for the notification system.
 *
 * Tests cover:
 * - Notification bell badge display
 * - Notification popover interactions
 * - Mark as read functionality
 * - Navigation from notifications
 * - Push notification settings
 */

import { test, expect } from "./helpers/base-test";
import type { APIRequestContext, Page } from "@playwright/test";
import { loginAs, resetSeededNotifications } from "./helpers/auth";
import { waitForPageReady } from "./helpers/navigation";
import { TEST_CATALOG_ID, TEST_EVENTS, URLS } from "./helpers/fixtures";

const NOTIFICATIONS_LABEL = /notifications|oznámení/i;
const EMPTY_NOTIFICATIONS_LABEL = /no notifications|žádná oznámení/i;
const MARK_ALL_READ_LABEL = /mark all read|mark all as read|označit vše jako přečtené/i;
const SETTINGS_HEADING_LABEL = /settings|nastavení|notification settings|nastavení oznámení/i;
const PUSH_NOTIFICATIONS_LABEL = /push notifications|push oznámení/i;
const ABOUT_NOTIFICATIONS_LABEL = /about notifications|o oznámeních/i;
const BACK_TO_CATALOG_LABEL = /back to catalog|zpět do katalogu/i;
const PUSH_UNAVAILABLE_LABEL =
  /not supported|nepodporováno|permission denied|oprávnění.*zamítnuto|notifications blocked|zablokov/i;

function getBellButton(page: Page) {
  return page.getByRole("button", { name: NOTIFICATIONS_LABEL }).first();
}

async function getUnreadBadgeCount(page: Page): Promise<number> {
  const badge = getBellButton(page).locator('[data-testid="notification-badge"]').first();
  const count = await badge.count();
  if (count === 0) return 0;

  const text = (await badge.textContent())?.trim() ?? "";
  if (text === "99+") return 99;
  const parsed = Number.parseInt(text, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface EventListItem {
  id: number;
  title: string | null;
}

async function getEventIdByTitle(
  request: APIRequestContext,
  title: string
): Promise<number> {
  const params = new URLSearchParams({
    search: title,
    limit: "50",
  });
  const response = await request.get(`/api/catalogs/${TEST_CATALOG_ID}/events?${params.toString()}`);
  expect(response.ok()).toBeTruthy();

  const body = (await response.json()) as { events: EventListItem[] };
  const event = body.events.find((item) => item.title === title);
  if (!event) {
    throw new Error(`Seeded event not found by title: ${title}`);
  }
  return event.id;
}

test.describe("Notifications", () => {
  test.describe("Notification Bell - Basic UI", () => {
    test("bell icon is visible in header for authenticated users", async ({ page }) => {
      await loginAs(page, "reader");
      await waitForPageReady(page);

      // Bell button should be visible in the header
      const bellButton = getBellButton(page);
      await expect(bellButton).toBeVisible({ timeout: 10000 });
    });

    test("popover opens when bell is clicked", async ({ page }) => {
      await loginAs(page, "reader");
      await waitForPageReady(page);

      // Click bell
      const bellButton = getBellButton(page);
      await bellButton.click();

      // Popover should open with notifications heading. On mobile the
      // drawer renders both an outer DrawerTitle (h2) and an inner popover
      // heading, so match any visible heading named "Notifications".
      const popoverHeading = page
        .getByRole("heading", { name: NOTIFICATIONS_LABEL })
        .filter({ visible: true })
        .first();
      await expect(popoverHeading).toBeVisible({ timeout: 5000 });
    });

    test("shows empty state when no notifications", async ({ context, page }) => {
      // Releasing an event notifies everybody who can open the catalog, and
      // other tests release events at the same time, so the empty list is
      // answered here instead of being cleared in the database.
      await context.route(/\/api\/notifications(\?|$)/, (route) =>
        route.fulfill({ json: { notifications: [], unreadCount: 0 } })
      );
      await loginAs(page, "reader");
      await waitForPageReady(page);

      // Click bell
      const bellButton = getBellButton(page);
      await bellButton.click();

      // Should show empty state message
      const emptyMessage = page.getByText(EMPTY_NOTIFICATIONS_LABEL);
      await expect(emptyMessage).toBeVisible({ timeout: 5000 });
    });

    test("links to settings page from popover", async ({ page }) => {
      await loginAs(page, "reader");
      await waitForPageReady(page);

      // Click bell
      const bellButton = getBellButton(page);
      await bellButton.click();

      // Find and click settings link
      const settingsLink = page.getByRole("link", { name: /settings/i }).first();
      await expect(settingsLink).toBeVisible({ timeout: 5000 });
      await settingsLink.click();

      // Should navigate to settings
      await expect(page).toHaveURL(/\/settings/);
    });
  });

  test.describe("Notification Display - With Seeded Data", () => {
    // A release in events.spec.ts or release-visibility.spec.ts would add to
    // the unread count.
    test.describe.configure({ mode: "serial", lock: "event-release" });

    /**
     * Tests using superadmin who has seeded notifications:
     * - 2 unread notifications for released events
     */
    test.beforeEach(async () => {
      await resetSeededNotifications("superadmin");
    });

    test("shows unread badge count for users with notifications", async ({ page }) => {
      await loginAs(page, "superadmin");
      await waitForPageReady(page);

      // Bell button should show badge with unread count
      const bellButton = getBellButton(page);
      await expect(bellButton).toBeVisible({ timeout: 10000 });

      // The 2 seeded ones; an earlier release in another test can add more.
      await expect
        .poll(() => getUnreadBadgeCount(page), { timeout: 5000 })
        .toBeGreaterThanOrEqual(2);
    });

    test("displays notification list with event titles", async ({ page }) => {
      await loginAs(page, "superadmin");
      await waitForPageReady(page);

      // Open notifications popover
      const bellButton = getBellButton(page);
      await bellButton.click();

      // Should show notification items with event titles
      const firstEvent = TEST_EVENTS[0].title;
      const secondEvent = TEST_EVENTS[2].title;

      await expect(page.getByText(firstEvent)).toBeVisible({ timeout: 5000 });
      await expect(page.getByText(secondEvent)).toBeVisible({ timeout: 5000 });
    });

    test("clicking notification navigates to event page", async ({ page }) => {
      await loginAs(page, "superadmin");
      await waitForPageReady(page);

      // Open notifications popover
      const bellButton = getBellButton(page);
      await bellButton.click();

      // Click on the first notification
      const firstEvent = TEST_EVENTS[0].title;
      const eventId = await getEventIdByTitle(page.request, firstEvent);
      const notificationLink = page.getByRole("link", { name: new RegExp(firstEvent) });
      await notificationLink.click();

      // Should navigate to the event page
      const expectedUrl = URLS.event(eventId);
      await expect(page).toHaveURL(new RegExp(expectedUrl));
    });

    test("mark all as read button clears unread count", async ({ page }) => {
      await loginAs(page, "superadmin");
      await waitForPageReady(page);

      // Open notifications popover
      const bellButton = getBellButton(page);
      await bellButton.click();

      // Click "Mark all as read" button
      const markAllButton = page.getByRole("button", { name: MARK_ALL_READ_LABEL });
      await expect(markAllButton).toBeVisible({ timeout: 5000 });
      await markAllButton.click();

      // Badge should disappear after mutation settles
      await expect.poll(() => getUnreadBadgeCount(page), { timeout: 10000 }).toBe(0);
    });

    test("clicking individual notification marks it as read", async ({ page }) => {
      await loginAs(page, "superadmin");
      await waitForPageReady(page);

      // Ensure deterministic unread state before action
      const initialUnread = await getUnreadBadgeCount(page);
      expect(initialUnread).toBeGreaterThan(0);

      // Open notifications popover
      const bellButton = getBellButton(page);
      await bellButton.click();

      // Click on a notification (this should mark it as read)
      const firstEvent = TEST_EVENTS[0].title;
      const notificationLink = page.getByRole("link", { name: new RegExp(firstEvent) });
      await notificationLink.click();
      await expect(page).toHaveURL(/\/event\/\d+/);

      // Navigate back
      await page.goBack();
      await waitForPageReady(page);

      // Badge count should decrease after opening one notification
      await expect
        .poll(() => getUnreadBadgeCount(page), { timeout: 10000 })
        .toBeLessThan(initialUnread);
    });
  });

  test.describe("Notification Settings Page", () => {
    test("settings page loads correctly", async ({ page }) => {
      await loginAs(page, "reader");
      await page.goto("/settings");
      await waitForPageReady(page);

      // Page title should be visible
      const pageTitle = page.getByRole("heading", { name: SETTINGS_HEADING_LABEL });
      await expect(pageTitle).toBeVisible({ timeout: 10000 });
    });

    // The test stack has no VAPID keys, so the page must say that push is not
    // available instead of offering a switch that cannot work. Subscribing for
    // real needs a push service, which the test browsers do not have.
    test("says when push notifications are not available", async ({ page }) => {
      await loginAs(page, "reader");
      await page.goto("/settings");
      await waitForPageReady(page);

      await expect(page.getByText(PUSH_NOTIFICATIONS_LABEL).first()).toBeVisible();
      await expect(page.getByText(PUSH_UNAVAILABLE_LABEL).first()).toBeVisible();
      await expect(page.locator("#push-toggle")).toHaveCount(0);
    });

    test("shows about section", async ({ page }) => {
      await loginAs(page, "reader");
      await page.goto("/settings");
      await waitForPageReady(page);

      // About section should be visible
      const aboutHeading = page.getByRole("heading", { name: ABOUT_NOTIFICATIONS_LABEL });
      await expect(aboutHeading).toBeVisible({ timeout: 10000 });
    });

    test("back link returns to catalog", async ({ page }) => {
      await loginAs(page, "reader");
      await page.goto("/settings");
      await waitForPageReady(page);

      // Find and click back link
      const backLink = page.getByRole("link", { name: BACK_TO_CATALOG_LABEL });
      await expect(backLink).toBeVisible({ timeout: 10000 });
      await backLink.click();

      // Should navigate to catalog
      await expect(page).toHaveURL(/\/catalog/);
    });
  });
});
