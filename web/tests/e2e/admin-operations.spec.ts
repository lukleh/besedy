/**
 * The Operations page: what happened, for system administrators only.
 */
import { loginAs } from "./helpers/auth";
import { expect, test } from "./helpers/base-test";
import { TEST_AUDIO_FILES, TEST_CATALOG_ID, URLS } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";

test.describe("Operations", () => {
  test("an error in a browser is one row that opens to its stack trace", async ({ page }) => {
    await loginAs(page, "superadmin");
    const message = `Operations test ${test.info().project.name} ${Date.now()}`;
    for (const stack of [`at older (${message})`, `at newest (${message})`]) {
      const report = { message, stack, url: `${URLS.catalog}/event/1` };
      expect((await page.request.post("/api/csp-report/client-error", { data: report })).ok()).toBe(true);
    }

    await page.goto(URLS.operations);
    await page.getByRole("navigation", { name: "Operations" }).getByRole("link", { name: "Errors" }).click();
    await expect(page).toHaveURL(/tab=errors/);
    const row = page.getByRole("button", { name: message });
    await expect(row).toContainText("2×");
    await expect(row).toContainText("1 person");
    await row.click();
    await expect(page.getByText(`at newest (${message})`)).toBeVisible();
    await expect(page.getByText(`at older (${message})`)).toHaveCount(0);
  });

  test("an entry of the history opens to its details, and back", async ({ page }) => {
    await loginAs(page, "superadmin");
    // Reading is written down too, but shown only when asked for.
    expect((await page.request.get(`/api/catalogs/${TEST_CATALOG_ID}/recordings`)).ok()).toBe(true);
    await page.goto(URLS.operations);
    await waitForPageReady(page);
    const opened = page.getByRole("link", { name: /opened the catalog/ });
    await expect(opened).toHaveCount(0);
    // A list on a computer, a drawer with buttons on a phone.
    await page
      .getByRole("combobox", { name: /What to show/ })
      .or(page.getByRole("button", { name: /What to show/ }))
      .filter({ visible: true })
      .click();
    await page
      .getByRole("option", { name: /^Sign-ins/ })
      .or(page.getByRole("button", { name: /^Sign-ins/ }))
      .filter({ visible: true })
      .click();
    await opened.first().click();
    await expect(page).toHaveURL(/\/admin\/audit\/.+/);
    // On a phone the menu is off the screen, but it says the same.
    await expect(page.locator('aside a[aria-current="page"]')).toHaveAttribute("href", "/admin/operations");
    await page.getByRole("link", { name: "Back to the history of changes" }).click();
    await expect(page).toHaveURL(/\/admin\/operations$/);
  });

  test("played recordings are shown on their own", async ({ page }) => {
    await loginAs(page, "superadmin");
    const { hash } = TEST_AUDIO_FILES[0];
    const audio = await page.request.get(`/api/catalogs/${TEST_CATALOG_ID}/recordings/${hash}/audio`, {
      headers: { Range: "bytes=0-1" },
    });
    expect(audio.ok()).toBe(true);
    await page.goto(URLS.operations);
    await waitForPageReady(page);
    const played = page.getByRole("link", { name: /played/i });
    await expect(played).toHaveCount(0);
    await page
      .getByRole("combobox", { name: /What to show/ })
      .or(page.getByRole("button", { name: /What to show/ }))
      .filter({ visible: true })
      .click();
    await page
      .getByRole("option", { name: "Played recordings" })
      .or(page.getByRole("button", { name: "Played recordings" }))
      .filter({ visible: true })
      .click();
    await expect(played.first()).toBeVisible();
  });

  test("the old addresses lead to their tabs", async ({ page }) => {
    await loginAs(page, "superadmin");
    for (const [old, now] of [
      ["/admin/audit", "/admin/operations"],
      ["/admin/client-errors", "/admin/operations?tab=errors"],
      ["/admin/web-updates", "/admin/operations?tab=errors"],
      ["/admin/mcp", "/admin/operations?tab=ai"],
    ]) {
      await page.goto(old);
      expect(page.url().endsWith(now)).toBe(true);
    }
  });

  test("a catalog administrator gets neither the page nor its data", async ({ page }) => {
    await loginAs(page, "catalog_admin");
    await page.goto(URLS.operations);
    await expect(page).toHaveURL(/\/admin$/);
    await expect(page.locator('a[href^="/admin/operations"]')).toHaveCount(0);
    for (const api of ["audit", "client-errors", "mcp-usage"]) {
      expect((await page.request.get(`/api/admin/${api}`)).status()).toBe(403);
    }
  });
});
