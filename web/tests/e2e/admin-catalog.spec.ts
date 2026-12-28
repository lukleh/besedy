/**
 * The Katalog page and the lists: what each role finds there, and where the
 * addresses of the former Manage catalog lead.
 */
import { loginAs } from "./helpers/auth";
import { expect, test } from "./helpers/base-test";
import { TEST_CATALOG_ID, URLS } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";

const PARTS = ["Name", "Transcript check rules", "Download transcripts", "Server files and synchronization", "Transcript order"];

test.describe("Catalog page", () => {
  for (const [role, parts, canEditRules] of [
    ["host", [PARTS[1]], false],
    ["curator", [PARTS[1], PARTS[2]], false],
    ["catalog_admin", PARTS.slice(0, 3), true],
    ["admin", PARTS, true],
  ] as const) {
    test(`a ${role} finds the parts for them`, async ({ page }) => {
      await loginAs(page, role);
      await page.goto("/admin/catalog");
      await waitForPageReady(page);
      for (const part of PARTS) {
        await expect(page.getByRole("heading", { level: 2, name: new RegExp(`^${part}`) })).toHaveCount(
          (parts as readonly string[]).includes(part) ? 1 : 0
        );
      }
      await expect(page.getByText("A catalog administrator changes the rules.")).toHaveCount(canEditRules ? 0 : 1);
      await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(canEditRules ? 1 : 0);
      // The paths are not even in the page of somebody who may not see them.
      expect((await page.content()).includes("audio_catalog_test.csv")).toBe(role === "admin");
    });
  }

  test("a draft of the rules survives leaving the page", async ({ page }) => {
    await loginAs(page, "catalog_admin");
    await page.goto("/admin/catalog");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const text = page.getByRole("textbox", { name: "Transcript check rules" });
    await text.fill("A draft that was not saved");
    await page.goto(URLS.catalog);
    await page.goto("/admin/catalog");
    await expect(text).toHaveValue("A draft that was not saved");
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(text).toHaveCount(0);
  });

  test("an administrator syncs and sees the paths, but cannot change them", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto("/admin/catalog");
    await page.getByRole("button", { name: /^Server files/ }).click();
    await expect(page.getByText("The paths are changed on the server.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sync catalog" })).toBeEnabled();
    const refused = await page.request.put(`/api/catalogs/${TEST_CATALOG_ID}`, {
      data: { metadataCatalogPath: "/elsewhere.csv" },
      headers: { Origin: new URL(page.url()).origin },
    });
    expect(refused.status()).toBe(400);
  });

  test("every page can be reached from the menu on a phone held sideways", async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 320 });
    await loginAs(page, "admin");
    await page.goto("/admin/catalog");
    await page.getByRole("button", { name: "Open menu" }).click();
    const last = page.getByRole("navigation", { name: "Admin" }).getByRole("link").last();
    const href = await last.getAttribute("href");
    await last.click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
  });

  test("the lists switch without leaving the page", async ({ page }) => {
    await loginAs(page, "curator");
    await page.goto("/admin/lookups");
    await page.getByPlaceholder("Enter location name...").fill("Half a name");
    await page.getByRole("link", { name: "Recorders", exact: true }).click();
    await expect(page).toHaveURL(/list=recorders/);
    await expect(page.getByPlaceholder("Enter recorder name...")).toHaveValue("");
  });

  test("old addresses lead to the new pages", async ({ page }) => {
    await loginAs(page, "admin");
    for (const [from, to] of [
      [URLS.oldCatalogSettings, "/admin"],
      [`${URLS.oldCatalogSettings}/metadata`, "/admin/lookups"],
      [`${URLS.oldCatalogSettings}/metadata/albums`, "/admin/lookups?list=albums"],
      ["/admin/catalogs", "/admin/catalog"],
      ["/admin/transcript-order", "/admin/catalog"],
    ]) {
      await page.goto(from);
      await expect(page).toHaveURL(new URL(to, page.url()).href);
    }
  });
});
