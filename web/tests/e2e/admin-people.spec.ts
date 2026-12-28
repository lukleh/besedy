/**
 * The people page inside the administration, for people who are not
 * administrators: how they get there and what stays closed to them.
 */
import { loginAs, signInWithMockOAuth, ROLE_EMAILS } from "./helpers/auth";
import { expect, test } from "./helpers/base-test";
import { URLS } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";

test.describe("People page for a host", () => {
  test("a host gets there from any page and sees no other administration", async ({ page }) => {
    await loginAs(page, "host");
    await page.goto(URLS.catalog);
    await waitForPageReady(page);
    // Wide screens have the link in the header, phones in the user menu.
    const inHeader = page.getByTestId("header-sprava");
    await expect(inHeader).toBeAttached();
    if (await inHeader.isVisible()) {
      await inHeader.click();
    } else {
      await page.getByTestId("user-menu-trigger").filter({ visible: true }).click();
      await page.getByRole("dialog").getByRole("link", { name: "Admin" }).click();
    }
    await expect(page).toHaveURL(/\/admin\/people/);
    await expect(page.getByRole("heading", { level: 1, name: "People" })).toBeVisible();
    await expect(page.locator('a[href="/admin"], a[href="/admin/users"]')).toHaveCount(0);

    await page.getByTestId("header-back").click();
    await expect(page).toHaveURL(new RegExp(URLS.catalog));
  });

  test("other pages and the old address lead a host to the people page", async ({ page }) => {
    await loginAs(page, "host");
    for (const address of ["/admin", "/admin/users", "/admin/audit", "/admin/lookups", URLS.oldCatalogSettings]) {
      await page.goto(address);
      await expect(page).toHaveURL(/\/admin\/people$/);
    }
    for (const api of ["users", "audit", "client-errors", "mcp-usage", "dashboard/stats", "corrections"]) {
      expect((await page.request.get(`/api/admin/${api}`)).status()).toBe(403);
    }
  });

  test("a host who is signed out comes back to the people page", async ({ page }) => {
    await page.goto(URLS.people);
    await expect(page).toHaveURL(/\/auth\/signin/);
    await signInWithMockOAuth(page, ROLE_EMAILS.host);
    await expect(page).toHaveURL(/\/admin\/people$/);
    await expect(page.getByTestId("people-list")).toBeVisible();
  });
});
