/**
 * The progress of transcript checks: who can open the page and its API, and
 * that nobody learns there about recordings they may not see.
 *
 * Checking transcripts does not open it. What the page shows once a check is
 * under way is covered in correction.spec.ts.
 *
 * @tags @smoke
 */

import { test, expect } from "./helpers/base-test";
import {
  addArchivedCheck,
  addUnpublishedRecording,
  loginAs,
  purgeArchivedCheck,
  purgeRecording,
  ROLE_EMAILS,
} from "./helpers/auth";
import { TEST_AUDIO_FILES, TEST_CATALOG_ID, TEST_USERS } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";

const PAGE = "/admin/corrections";
const API = `/api/catalogs/${TEST_CATALOG_ID}/correction/progress`;

test.describe("Check progress @smoke", () => {
  for (const role of ["host", "curator", "catalog_admin", "admin"] as const) {
    test(`a ${role} opens the page`, async ({ page }) => {
      await loginAs(page, role);
      await page.goto(PAGE);
      await waitForPageReady(page);

      await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
      await expect(page.getByRole("heading", { level: 1, name: "Check progress" })).toBeVisible();
      await expect(page.getByTestId("check-progress-summary")).toBeVisible({ timeout: 20000 });
      await expect(page.locator(`a[href="${PAGE}"]`).first()).toBeAttached();
    });
  }

  for (const role of ["corrector", "reader"] as const) {
    test(`a ${role} does not`, async ({ page }) => {
      await loginAs(page, role);
      expect((await page.request.get(API)).status()).toBe(403);
      await page.goto(PAGE);
      await waitForPageReady(page);
      await expect(page).not.toHaveURL(new RegExp(PAGE));
    });
  }

  test("a host does not learn who worked on a recording they may not see", async ({ page }) => {
    // The main recording of a released event, and one that is not published.
    const seen = TEST_AUDIO_FILES[4].hash;
    const hidden = await addUnpublishedRecording(TEST_AUDIO_FILES[1].hash);
    const checks = [
      await addArchivedCheck(seen, ROLE_EMAILS.downloader),
      await addArchivedCheck(hidden, ROLE_EMAILS.noaccess),
    ];
    try {
      await loginAs(page, "curator");
      const everything = await (await page.request.get(API)).text();
      expect(everything).toContain(hidden);
      expect(everything).toContain(TEST_USERS.noaccess.name);

      await loginAs(page, "host");
      const allowed = await (await page.request.get(API)).text();
      expect(allowed).toContain(TEST_USERS.downloader.name);
      expect(allowed).not.toContain(hidden);
      expect(allowed).not.toContain(TEST_USERS.noaccess.name);

      await page.goto(PAGE);
      const people = page.getByTestId("check-progress-person");
      await expect(people.filter({ hasText: TEST_USERS.downloader.name })).toBeVisible();
      await expect(people.filter({ hasText: TEST_USERS.noaccess.name })).toHaveCount(0);
    } finally {
      for (const id of checks) await purgeArchivedCheck(id);
      await purgeRecording(hidden);
    }
  });
});
