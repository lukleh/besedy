/**
 * Pending admission system E2E tests.
 *
 * Tests the pending-admission flow for adding new users to the allowlist.
 * These tests focus on the admission API and on adding people in the people list.
 */

import { test, expect } from "./helpers/base-test";
import { loginAs } from "./helpers/auth";
import { URLS, TEST_CATALOG_ID } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";
import { addPerson, findPerson } from "./helpers/people";
import {
  createPendingAdmission,
  deletePendingAdmission,
  getPendingAdmission,
  listPendingAdmissions,
} from "./helpers/pending-admissions";

test.describe("Pending Admission Management", () => {
  // Helper to generate unique email for each test execution
  // Using Date.now() + random suffix to avoid conflicts across parallel browsers
  const uniqueEmail = (suffix: string) =>
    `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${suffix}@example.com`;

  test.describe("Admin API", () => {
    test("admin cannot create a sign-in-only invitation", async ({
      page,
    }) => {
      // Login as admin to get auth cookies
      await loginAs(page, "admin");

      const email = uniqueEmail("basic");
      const response = await page.request.post("/api/admin/portal-admissions", {
        data: { email },
      });

      expect(response.status()).toBe(400);
      const admissions = await listPendingAdmissions(page.request);
      expect(admissions.some((admission) => admission.email === email)).toBe(false);
    });

    test("admin can create pending admission with catalog access", async ({
      page,
    }) => {
      await loginAs(page, "admin");

      const email = uniqueEmail("with-access");
      const admission = await createPendingAdmission(page.request, {
        email,
        catalogId: TEST_CATALOG_ID,
        role: "reader",
      });

      expect(admission.id).toBeDefined();
      expect(admission.email).toBe(email);
      expect(admission.catalogAccess?.catalogId).toBe(TEST_CATALOG_ID);
      expect(admission.catalogAccess?.role).toBe("reader");
    });

    test("admin can list pending admissions", async ({ page }) => {
      await loginAs(page, "admin");

      // Create a test pending admission
      const email = uniqueEmail("list");
      await createPendingAdmission(page.request, { email, catalogId: TEST_CATALOG_ID, role: "reader" });

      // List pending admissions
      const admissions = await listPendingAdmissions(page.request);

      // Should include our new pending admission
      const found = admissions.find((admission) => admission.email === email);
      expect(found).toBeDefined();
      expect(found?.status).toBe("PENDING");
    });

    test("editing cannot turn an invitation into sign-in-only access", async ({ page }) => {
      await loginAs(page, "admin");
      const email = uniqueEmail("retain-access");
      await createPendingAdmission(page.request, {
        email,
        catalogId: TEST_CATALOG_ID,
        role: "reader",
      });

      const response = await page.request.patch(
        `/api/admin/portal-admissions/${encodeURIComponent(email)}`,
        { data: { catalogId: null } }
      );

      expect(response.status()).toBe(400);
      const admission = await getPendingAdmission(page.request, email);
      expect(admission.catalogId).toBe(TEST_CATALOG_ID);
      expect(admission.role).toBe("reader");
    });

    test("admin can revoke pending admission", async ({ page }) => {
      await loginAs(page, "admin");

      // Create pending admission
      const email = uniqueEmail("revoke");
      const admission = await createPendingAdmission(page.request, { email, catalogId: TEST_CATALOG_ID, role: "reader" });

      // Revoke it
      await deletePendingAdmission(page.request, admission.id);

      // Should not be in the list anymore
      const admissions = await listPendingAdmissions(page.request);
      const found = admissions.find(
        (pendingAdmission) => pendingAdmission.email === email
      );
      expect(found).toBeUndefined();
    });

    test("duplicate pending admission request is idempotent", async ({
      page,
    }) => {
      await loginAs(page, "admin");

      const email = uniqueEmail("duplicate");

      // First request creates the PENDING admission.
      const first = await createPendingAdmission(page.request, { email, catalogId: TEST_CATALOG_ID, role: "reader" });
      expect(first.status).toBe("PENDING");

      // A second request for the same email is treated as an update (the
      // admin-portal-admission-create flow only 409s on CLAIMED admissions
      // or existing users). Verify it succeeds and leaves exactly one row.
      const second = await createPendingAdmission(page.request, { email, catalogId: TEST_CATALOG_ID, role: "reader" });
      expect(second.status).toBe("PENDING");

      const admissions = await listPendingAdmissions(page.request);
      const matches = admissions.filter(
        (admission) => admission.email === email
      );
      expect(matches).toHaveLength(1);
    });

    test("non-admin cannot create pending admission", async ({ page }) => {
      // Login as regular user (host has catalog access but not admin)
      await loginAs(page, "host");

      const email = uniqueEmail("unauthorized");

      // Try to create pending admission - should fail
      const response = await page.request.post("/api/admin/portal-admissions", {
        data: { email },
      });

      expect(response.status()).toBe(403);
    });
  });

  test.describe("Catalog pending grants", () => {
    for (const viewer of ["admin", "host"] as const) {
      test(`${viewer} can add a person and change them before they sign in`, async ({ page }) => {
        const email = uniqueEmail(`${viewer}-added`);
        await loginAs(page, viewer);
        await page.goto(URLS.people);
        await waitForPageReady(page);

        await addPerson(page, email, /^Reader/);
        const row = await findPerson(page, email);
        await expect(row).toContainText("Not signed in yet");
        await row.click();
        const dialog = page.getByRole("dialog", { name: email });
        await dialog.getByRole("radio", { name: /^Listener/ }).check();
        // The buttons stay in view however long the form is.
        const save = dialog.getByRole("button", { name: "Save" });
        await expect(save).toBeInViewport({ ratio: 1 });
        await save.click();
        await expect(row).toContainText("Listener");
      });
    }

    test("host can add a pending grant via the catalog API", async ({
      page,
    }) => {
      await loginAs(page, "host");

      const email = uniqueEmail("host-pending-grant");

      // Use the dedicated pending-grant API (which creates pending grant or direct access)
      const response = await page.request.post(
        `/api/catalogs/${TEST_CATALOG_ID}/pending-catalog-grants`,
        {
          data: {
            email,
            role: "listener",
          },
        }
      );

      expect(response.ok()).toBeTruthy();
      const result = await response.json();
      expect(result.email).toBe(email);
      expect(result.role).toBe("listener");
      // For new users, this creates pending first-login state.
      expect(result.userStatus).toBe("PENDING");
    });
  });
});
