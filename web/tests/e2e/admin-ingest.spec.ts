/**
 * Uploads: who finds what on the page, and API gating.
 *
 * Processing itself needs the host Prefect worker and GPU backends, so these
 * tests cover who can reach the page, the admin API surface and an upload up to
 * the point where it is handed to the jobs service, which the stack lacks.
 *
 * @tags @smoke
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { test, expect } from "./helpers/base-test";
import { getUserIdByEmail, loginAs, pool, ROLE_EMAILS } from "./helpers/auth";
import { waitForPageReady } from "./helpers/navigation";
import { TEST_CATALOG_ID } from "./helpers/fixtures";
import { execInWebContainer } from "./helpers/stack";

test.describe("Admin Ingest @smoke", () => {
  test("admin can open the ingest page from the admin area", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto("/admin/ingest");
    await waitForPageReady(page);

    await expect(page).toHaveURL(/\/admin\/ingest/);
    await expect(page.getByTestId("admin-ingest-page")).toBeVisible();
    await expect(page.getByTestId("ingest-upload-card")).toBeVisible();
    // Nothing selected yet, so the upload action stays disabled.
    await expect(page.getByTestId("ingest-upload-button")).toBeDisabled();
    await expect(page.locator('a[href="/admin/ingest"]').first()).toBeAttached();
  });

  test("dropping files fills the upload list and skips unsupported ones", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto("/admin/ingest");
    await waitForPageReady(page);

    const dataTransfer = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["audio"], "talk.MP3", { type: "audio/mpeg" }));
      transfer.items.add(new File(["text"], "notes.txt", { type: "text/plain" }));
      return transfer;
    });
    await page.getByTestId("ingest-dropzone").dispatchEvent("drop", { dataTransfer });

    const list = page.getByTestId("ingest-upload-list");
    await expect(list).toContainText("talk.MP3");
    await expect(list).not.toContainText("notes.txt");
    // The skipped file is named in a toast; on mobile the toast also carries a
    // screen-reader copy of its description, hence `first()`.
    await expect(page.getByText("notes.txt").first()).toBeVisible();
    await expect(page.getByTestId("ingest-upload-button")).toBeEnabled();
  });

  test("a file dropped outside the drop zone does not leave the page", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto("/admin/ingest");
    await waitForPageReady(page);

    const blocked = await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["audio"], "talk.mp3", { type: "audio/mpeg" }));
      const drop = new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      });
      document.querySelector("h1")?.dispatchEvent(drop);
      return drop.defaultPrevented;
    });

    expect(blocked).toBe(true);
    await expect(page.getByTestId("ingest-upload-list")).toHaveCount(0);
  });

  test("an upload in chunks is stored intact and waits for a new submit", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "Desktop Chrome", "One upload of this size is enough");
    test.setTimeout(90_000);

    // Just over the default chunk size, so the first chunk is as large as any
    // in production and has to fit the server's request body limit.
    const filename = `upload-${randomUUID()}.wav`;
    const source = randomBytes(51_000_000);
    const filePath = testInfo.outputPath(filename);
    await fs.writeFile(filePath, source);
    const chunks: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT" && request.url().includes("/chunks/")) chunks.push(request.url());
    });

    await loginAs(page, "admin");
    try {
      await page.goto("/admin/ingest");
      await waitForPageReady(page);
      await page.getByTestId("ingest-file-input").setInputFiles(filePath);
      await page.getByTestId("ingest-upload-button").click();

      // Nothing takes the job here, as when the jobs service is down: the
      // administrator is told so and can submit the stored file again.
      const row = page.getByTestId("ingest-intake-row").filter({ hasText: filename });
      const unconfirmed = row.getByText(/It is not certain that processing started|Není jisté, zda se zpracování spustilo/);
      const retry = row.getByRole("button", { name: /^(Retry submit|Znovu odeslat)$/ });
      await expect(unconfirmed).toBeVisible({ timeout: 60_000 });
      expect(new Set(chunks).size).toBeGreaterThan(1);
      await expect(retry).toBeVisible();
      const submitted = page.waitForResponse((response) => response.url().endsWith("/finalize"), { timeout: 30_000 });
      await retry.click();
      expect((await submitted).status()).toBe(502);
      await expect(unconfirmed).toBeVisible();
      await expect(retry).toBeEnabled();

      const { rows: [intake] } = await pool.query<{ id: string }>(
        "SELECT id FROM recording_intake WHERE original_filename = $1",
        [filename]
      );
      const directory = `/data/uploads/${TEST_CATALOG_ID}/incoming/${intake.id}`;
      expect(execInWebContainer("sha256sum", `${directory}/source.wav`).split(" ")[0]).toBe(
        createHash("sha256").update(source).digest("hex")
      );
    } finally {
      // The page offers no removal once a submit was tried, because the job
      // may be running; here it never does.
      const { rows } = await pool.query<{ id: string }>(
        "DELETE FROM recording_intake WHERE original_filename = $1 RETURNING id",
        [filename]
      );
      for (const { id } of rows) {
        execInWebContainer("rm", "-rf", `/data/uploads/${TEST_CATALOG_ID}/incoming/${id}`);
      }
      await fs.rm(filePath, { force: true });
    }
  });

  test("removing a cancelled upload warns that its recording may be in the catalog", async ({ page }) => {
    const id = randomUUID();
    const filename = `cancelled-${id}.mp3`;
    await pool.query(
      `INSERT INTO recording_intake (
         id, workflow_group_id, original_filename, stored_filename, expected_size_bytes, status, updated_at
       ) VALUES ($1, $2, $3, 'source.mp3', 10, 'CANCELLED', now())`,
      [id, TEST_CATALOG_ID, filename]
    );
    try {
      await loginAs(page, "admin");
      await page.goto("/admin/ingest");
      await waitForPageReady(page);
      await page
        .getByTestId("ingest-intake-row")
        .filter({ hasText: filename })
        .getByTestId("ingest-remove-button")
        .click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText(filename);
      await expect(dialog).toContainText(
        "If the recording already reached the catalog, it is deleted from there too"
      );
    } finally {
      await pool.query("DELETE FROM recording_intake WHERE id = $1", [id]);
    }
  });

  test("a curator reads the results on a phone and can change nothing", async ({ page }) => {
    const id = randomUUID();
    const filename = `a-long-name-of-a-recording-from-the-autumn-meeting-${id}.mp3`;
    const secret = "/data/uploads/somewhere/source.mp3: Invalid data found";
    await pool.query(
      `INSERT INTO recording_intake (
         id, workflow_group_id, requested_by_id, original_filename, stored_filename,
         expected_size_bytes, status, error_code, error_message, updated_at
       ) VALUES ($1, $2, $3, $4, 'source.mp3', 10, 'FAILED', 'undecodable_audio', $5, now())`,
      [id, TEST_CATALOG_ID, await getUserIdByEmail(ROLE_EMAILS.admin), filename, secret]
    );
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await loginAs(page, "curator");
      const answer = page.waitForResponse((response) => response.url().endsWith(`/api/catalogs/${TEST_CATALOG_ID}/uploads`));
      await page.goto("/admin/ingest");
      const body = await (await answer).text();
      await waitForPageReady(page);

      await expect(page.getByRole("heading", { level: 1, name: "Uploads" })).toBeVisible();
      const row = page.getByTestId("ingest-intake-row").filter({ hasText: filename });
      for (const text of ["Failed", "ffmpeg could not decode the file"]) {
        const box = await row.getByText(text, { exact: true }).boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      }
      await expect(page.getByTestId("ingest-upload-card")).toHaveCount(0);
      await expect(page.getByTestId("ingest-post-command-card")).toHaveCount(0);
      await expect(page.getByTestId("ingest-remove-button")).toHaveCount(0);
      for (const text of [body, await page.content()]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(ROLE_EMAILS.admin);
      }

      const origin = { Origin: new URL(page.url()).origin };
      expect((await page.request.get("/api/admin/ingest")).status()).toBe(403);
      expect((await page.request.get("/api/admin/ingest/post-command")).status()).toBe(403);
      const removal = await page.request.post(`/api/admin/ingest/${id}/remove`, { data: {}, headers: origin });
      expect(removal.status()).toBe(403);
    } finally {
      await pool.query("DELETE FROM recording_intake WHERE id = $1", [id]);
    }
  });

  test("the command after an upload is folded until it is opened", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto("/admin/ingest");
    await waitForPageReady(page);
    await expect(page.getByTestId("ingest-post-command-input")).toHaveCount(0);
    await page.getByRole("button", { name: "Post-ingest command" }).click();
    await expect(page.getByTestId("ingest-post-command-input")).toBeVisible();
  });

  test("hosts are redirected away from the ingest page", async ({ page }) => {
    await loginAs(page, "host");
    await page.goto("/admin/ingest");
    await waitForPageReady(page);

    await expect(page).not.toHaveURL(/\/admin\/ingest/);
    await expect(page.getByTestId("admin-ingest-page")).toHaveCount(0);
  });

  test("ingest API is admin-only", async ({ page }) => {
    await loginAs(page, "host");

    const list = await page.request.get("/api/admin/ingest");
    expect(list.status()).toBe(403);
    const results = await page.request.get(`/api/catalogs/${TEST_CATALOG_ID}/uploads`);
    expect(results.status()).toBe(403);

    const create = await page.request.post("/api/admin/ingest/uploads", {
      data: { catalogId: "20260101_000000", filename: "talk.mp3", sizeBytes: 10 },
    });
    expect(create.status()).toBe(403);
  });

  test("admin listing works and validates input", async ({ page }) => {
    await loginAs(page, "admin");

    const list = await page.request.get("/api/admin/ingest?limit=5");
    expect(list.ok()).toBe(true);
    const payload = await list.json();
    expect(Array.isArray(payload.intakes)).toBe(true);

    const badExtension = await page.request.post("/api/admin/ingest/uploads", {
      data: { catalogId: TEST_CATALOG_ID, filename: "notes.txt", sizeBytes: 10 },
    });
    expect(badExtension.status()).toBe(400);
  });
});
