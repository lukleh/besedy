/**
 * API Security Boundary Tests
 *
 * These tests verify that permission boundaries are enforced at the API level,
 * not just hidden in the UI. Critical for ensuring security even if UI is bypassed.
 *
 * Each test logs in as a specific role and attempts an API call that should be forbidden.
 */

import { test, expect } from "./helpers/base-test";
import {
  getUserIdByEmail,
  loginAs,
  purgeCatalogAccessByUserId,
  ROLE_EMAILS,
} from "./helpers/auth";
import { TEST_CATALOG_ID, FIRST_RECORDING } from "./helpers/fixtures";

test.describe("API Security Boundaries @security", () => {
  test("LISTENER cannot access transcript API", async ({ page }) => {
    await loginAs(page, "listener");

    // Try to fetch transcript directly via API
    const response = await page.request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/recordings/${FIRST_RECORDING.hash}/transcript?backend=faster-whisper/large-v3@silero_vad_v6@lang-cs`
    );

    // Should be forbidden (LISTENER role cannot view transcripts)
    expect(response.status()).toBe(403);
    const body = await response.json();
    expect(body.error).toMatch(/viewer|transcript|access/i);
  });

  test("LISTENER cannot browse the recordings API", async ({ page }) => {
    await loginAs(page, "listener");

    const response = await page.request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/recordings?status=incomplete`
    );

    expect(response.status()).toBe(403);
  });

  test("LISTENER cannot browse recording filter options", async ({ page }) => {
    await loginAs(page, "listener");

    const response = await page.request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/recordings/filter-options`
    );

    expect(response.status()).toBe(403);
  });

  test("READER cannot download audio via API", async ({ page }) => {
    await loginAs(page, "reader");

    // Try to download audio directly via API with download=true
    const response = await page.request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/recordings/${FIRST_RECORDING.hash}/audio?download=true`
    );

    // Should be forbidden (a reader without the download_audio extra cannot download)
    expect(response.status()).toBe(403);
    const body = await response.json();
    expect(body.error).toMatch(/download|permitted/i);
  });

  test("DOWNLOADER cannot edit metadata via API", async ({ page }) => {
    await loginAs(page, "downloader");

    // Try to PUT metadata directly via API
    const response = await page.request.put(
      `/api/catalogs/${TEST_CATALOG_ID}/recordings/${FIRST_RECORDING.hash}/metadata`,
      {
        data: { title: "Hacked Title" },
      }
    );

    // Should be forbidden (a reader cannot edit metadata)
    expect(response.status()).toBe(403);
    const body = await response.json();
    expect(body.error).toMatch(/permission|edit|metadata/i);
  });

  test("host cannot grant another host via API", async ({ page }) => {
    await loginAs(page, "host");

    const targetUserId = await getUserIdByEmail(ROLE_EMAILS.noaccess);

    // A host cannot grant another role carrying manage_access.
    const response = await page.request.post(
      `/api/catalogs/${TEST_CATALOG_ID}/access`,
      {
        data: {
          userId: targetUserId,
          role: "host",
          extraPermissions: [],
        },
      }
    );

    // Only catalog administrators can grant protected roles.
    expect(response.status()).toBe(403);
    const body = await response.json();
    expect(body.error).toMatch(/admin|owner/i);
  });

  test("Admin can grant catalog-admin access via API", async ({
    page,
  }, testInfo) => {
    // Skip on non-primary projects to avoid DB race when granting/revoking access to same user
    test.skip(
      testInfo.project.name !== "Desktop Chrome",
      "Mutation test runs only on Desktop Chrome to avoid parallel DB races"
    );

    await loginAs(page, "admin");

    // The 'mutation' user is dedicated to mutation tests to avoid race conditions.
    const targetUserId = await getUserIdByEmail("mutation@besedy.test");

    // A system admin resolves as a catalog administrator.
    const response = await page.request.post(
      `/api/catalogs/${TEST_CATALOG_ID}/access`,
      {
        data: {
          userId: targetUserId,
          role: "catalog_admin",
          extraPermissions: [],
        },
      }
    );

    // Catalog administrators can grant any catalog role.
    expect(response.status()).toBe(201);

    // Clean up - revoke the access we just granted
    const revokeResponse = await page.request.delete(
      `/api/catalogs/${TEST_CATALOG_ID}/access/${targetUserId}`
    );
    expect([200, 204]).toContain(revokeResponse.status());

    // The DELETE endpoint is a soft-revoke. Delete the row so the next run
    // starts clean.
    await purgeCatalogAccessByUserId(targetUserId, TEST_CATALOG_ID);
  });
});

test.describe("Unauthenticated API Access @security", () => {
  // These tests verify that APIs require authentication.
  // They use a fresh browser context (no cookies) to make unauthenticated requests.

  test("Unauthenticated request to transcript API returns 401", async ({
    request,
  }) => {
    // Direct API call without any session/cookies
    const response = await request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/recordings/${FIRST_RECORDING.hash}/transcript?backend=faster-whisper/large-v3@silero_vad_v6@lang-cs`
    );

    // Unauthenticated requests should return 401.
    expect(response.status()).toBe(401);
    const body = await response.json();
    expect(body.error).toMatch(/authentication required/i);
  });

  test("Unauthenticated request to audio API returns 401", async ({
    request,
  }) => {
    // Direct API call without any session/cookies
    const response = await request.get(
      `/api/catalogs/${TEST_CATALOG_ID}/recordings/${FIRST_RECORDING.hash}/audio`
    );

    // Unauthenticated requests should return 401.
    expect(response.status()).toBe(401);
    const body = await response.json();
    expect(body.error).toMatch(/authentication required/i);
  });

  test("Unauthenticated request to archive API returns 401", async ({
    request,
  }) => {
    // Direct API call without any session/cookies
    const response = await request.get(`/api/archive`);

    expect(response.status()).toBe(401);
  });
});
