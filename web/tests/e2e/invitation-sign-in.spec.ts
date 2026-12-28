/**
 * Getting in: an invited person signs in through the sign-in page, a stranger
 * is refused. The mock OAuth server stands in for Google.
 *
 * @tags @smoke
 */

import { test, expect } from "./helpers/base-test";
import {
  devLogin,
  getUserIdByEmail,
  purgeInvitedUser,
  signInWithMockOAuth,
} from "./helpers/auth";
import { FIRST_RECORDING, TEST_CATALOG_ID, URLS } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";
import { addPerson, findPerson } from "./helpers/people";

const SHARED_LINK = URLS.recording(FIRST_RECORDING.hash);
const FIRST_SENTENCE = "Dobrý den, vítejte u dnešního rozhovoru.";

const uniqueEmail = (suffix: string) =>
  `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${suffix}@example.com`;

test.describe("Invitation sign-in @smoke", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "Desktop Chrome", "Desktop Chrome only");
  });

  test("invited person signs in at a shared link and is locked out once access is revoked", async ({
    page,
    browser,
  }) => {
    const email = uniqueEmail("invited");
    const hostContext = await browser.newContext();
    try {
      const host = await hostContext.newPage();
      await devLogin(host, "host");
      await host.goto(URLS.people);
      await addPerson(host, email, /^Reader/);
      let row = await findPerson(host, email);
      await expect(row).toContainText("Reader");
      await expect(row).toContainText("Not signed in yet");

      // Signed out, the link leads to sign-in; signed in, it opens.
      await page.goto(SHARED_LINK);
      await expect(page).toHaveURL(/\/auth\/signin/);
      await signInWithMockOAuth(page, email);
      await expect(page).toHaveURL(SHARED_LINK);
      await expect(page.getByText(FIRST_SENTENCE).first()).toBeVisible();

      // A reader manages nothing.
      const accessApi = `/api/catalogs/${TEST_CATALOG_ID}/access`;
      expect((await page.request.get(accessApi)).status()).toBe(403);
      await page.goto(URLS.oldCatalogSettings);
      await expect(page).toHaveURL(URLS.catalog);
      await page.goto(URLS.people);
      await expect(page).toHaveURL(URLS.catalog);

      await host.reload();
      await waitForPageReady(host);
      row = await findPerson(host, email);
      await expect(row).toContainText("Reader");
      await expect(row).not.toContainText("Not signed in yet");

      await row.click();
      await host.getByRole("dialog").getByRole("button", { name: "Remove access" }).click();
      await host.getByRole("alertdialog").getByRole("button", { name: "Remove access" }).click();
      await expect(row).toContainText("Access removed");

      await page.goto(SHARED_LINK);
      await expect(page.locator("[data-not-found-page]")).toBeVisible();
      await expect(page.getByText(FIRST_SENTENCE)).toHaveCount(0);
      await page.goto("/catalog");
      await expect(page).toHaveURL(/\/auth\/no-access/);
    } finally {
      await hostContext.close();
      await purgeInvitedUser(email);
    }
  });

  test("person nobody invited is refused and gets no account", async ({ page }) => {
    const email = uniqueEmail("stranger");
    await page.goto(SHARED_LINK);
    await signInWithMockOAuth(page, email);

    await expect(page).toHaveURL(/\/auth\/unauthorized/);
    await expect(page.getByText("Access Not Authorized")).toBeVisible();
    await expect(page.getByText(`You tried to sign in with: ${email}`)).toBeVisible();

    await expect(getUserIdByEmail(email)).rejects.toThrow("User not found");
    expect((await page.request.get("/api/archive")).status()).toBe(401);
    await page.goto(SHARED_LINK);
    await expect(page).toHaveURL(/\/auth\/signin/);
  });
});
