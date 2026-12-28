/** What waits on the overview, and the weekly numbers, from real rows in the database. */
import { randomUUID } from "node:crypto";
import { getUserIdByEmail, loginAs, pool, ROLE_EMAILS, signInWithMockOAuth } from "./helpers/auth";
import { expect, test } from "./helpers/base-test";
import { TEST_AUDIO_FILES, TEST_CATALOG_ID } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";

const API = `/api/catalogs/${TEST_CATALOG_ID}/sprava-overview`;

test("a refused person can be added right from the overview", async ({ page, browser }) => {
  const email = `refused-${randomUUID().slice(0, 8)}@besedy.test`;
  const stranger = await browser.newPage();
  await stranger.goto("/auth/signin");
  await signInWithMockOAuth(stranger, email);
  await stranger.close();

  await loginAs(page, "catalog_admin");
  await page.goto("/admin");
  const row = page.getByTestId("overview-todo").getByRole("listitem").filter({ hasText: email });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Add person" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("textbox").first()).toHaveValue(email);
  await dialog.getByRole("button", { name: /^Add/ }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(email)).toHaveCount(0);
  await pool.query("DELETE FROM portal_admission WHERE email = $1", [email]);
});

test("what failed in the background shows to a system administrator only", async ({ page }) => {
  const id = randomUUID();
  const file = `${id}.wav`;
  const userId = await getUserIdByEmail(ROLE_EMAILS.reader);
  const upload = (name: string, status: string, minutesAgo: number, size = 1, hash: string | null = null) =>
    pool.query(
      `INSERT INTO recording_intake (id, workflow_group_id, original_filename, stored_filename, expected_size_bytes,
         status, created_at, updated_at, audio_hash)
       VALUES ($1, $2, $3, 'recording.wav', $4, $5::"RecordingIntakeStatus",
         now() at time zone 'utc' - make_interval(mins => $6), now() at time zone 'utc', $7)`,
      [`${id}-${randomUUID()}`, TEST_CATALOG_ID, name, size, status, minutesAgo, hash]
    );
  const [hashA, hashB] = ["a", "b"].map((letter) => letter.repeat(64));
  const kinds = async () => {
    const { todo } = (await (await page.request.get(API)).json()) as { todo: { kind: string; count?: number }[] };
    return new Map(todo.map((item) => [item.kind, item.count]));
  };
  await loginAs(page, "admin");
  const failedBefore = (await kinds()).get("failedUploads") ?? 0;
  try {
    await upload(file, "FAILED", 20);
    // Settled: the same audio arrived later.
    await upload(`first-${file}`, "FAILED", 20, 1, hashA);
    await upload(`renamed-${file}`, "SUCCEEDED", 10, 2, hashA);
    // Not settled: the audio was never known, so the same name and size prove nothing.
    await upload(`again-${file}`, "FAILED", 20);
    await upload(`again-${file}`, "SUCCEEDED", 10);
    // Not settled: a recorder gave another recording the same name.
    await upload(`REC001-${file}`, "FAILED", 30, 1);
    await upload(`REC001-${file}`, "SUCCEEDED", 10, 2);
    await upload(`REC002-${file}`, "FAILED", 30, 1, hashB);
    await upload(`REC002-${file}`, "SUCCEEDED", 10, 1, hashA);
    // Already in the catalog, so nothing waits.
    await upload(`duplicate-${file}`, "REJECTED", 5, 1, hashA);
    // Older than the newest uploads, and still not settled.
    await upload(`old-${file}`, "FAILED", 60 * 24 * 365);
    await pool.query(
      `INSERT INTO catalog_sync_state (workflow_group_id, source_key, file_path, fingerprint, synced_at, status, last_error)
       VALUES ($1, $2, '/data/x.csv', 'x', now() at time zone 'utc', 'ERROR', 'secret path')`,
      [TEST_CATALOG_ID, id]
    );
    await pool.query("INSERT INTO client_error_report (id, user_id, message, stack) VALUES ($1, $2, $3, 'secret stack')", [
      id,
      userId,
      `Broken ${id}`,
    ]);

    await page.goto("/admin");
    const todo = page.getByTestId("overview-todo");
    await expect(todo).toContainText(file);
    await expect(todo).toContainText("Catalog synchronization failed");
    await expect(todo).toContainText(`Broken ${id}`);
    expect((await kinds()).get("failedUploads")).toBe(failedBefore + 5);
    const list = async () => (await page.request.get("/api/admin/ingest?limit=1")).text();
    const listed = await list();
    for (const name of [file, `again-${file}`, `REC001-${file}`, `REC002-${file}`, `old-${file}`]) expect(listed).toContain(`"${name}"`);
    expect(listed).not.toContain(`"first-${file}"`);
    expect(await (await page.request.get(API)).text()).not.toContain("secret");

    // An old upload stays on the page while it is being removed, and leaves with it.
    const setOld = (status: string) =>
      pool.query(`UPDATE recording_intake SET status = $1::"RecordingIntakeStatus" WHERE original_filename = $2`, [
        status,
        `old-${file}`,
      ]);
    for (const status of ["REMOVING", "UPLOADING", "RUNNING"]) {
      await setOld(status);
      expect(await list()).toContain(`"old-${file}"`);
    }
    await setOld("REMOVED");
    expect(await list()).not.toContain(`"old-${file}"`);

    await loginAs(page, "catalog_admin");
    const seen = await kinds();
    for (const kind of ["failedUploads", "failedSync", "appErrors"]) expect(seen.has(kind)).toBe(false);
  } finally {
    await pool.query("DELETE FROM recording_intake WHERE id LIKE $1", [`${id}-%`]);
    await pool.query("DELETE FROM catalog_sync_state WHERE source_key = $1", [id]);
    await pool.query("DELETE FROM client_error_report WHERE id = $1", [id]);
  }
});

test("a host is sent on and learns nothing", async ({ page }) => {
  await loginAs(page, "host");
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin\/people$/);
  expect((await page.request.get(API)).status()).toBe(403);
});

test("weeks run from Monday to Sunday in Prague and count a person once", async ({ page }) => {
  const users = [randomUUID(), randomUUID()];
  const { rows } = await pool.query<{ monday: string; utc: Date }>(
    `SELECT to_char(m, 'YYYY-MM-DD') AS monday, m AT TIME ZONE 'Europe/Prague' AS utc
     FROM (SELECT date_trunc('week', now() AT TIME ZONE 'Europe/Prague') - interval '5 weeks' AS m) w`
  );
  const [{ monday, utc }] = rows;
  const minutes = (count: number) => new Date(utc.getTime() + count * 60_000).toISOString().replace("Z", "");
  const hashes = TEST_AUDIO_FILES.slice(0, 2).map((file) => file.hash);
  await loginAs(page, "curator");
  const peopleIn = async () => {
    const { listeners } = (await (await page.request.get(API)).json()) as { listeners: { week: string; people: number }[] };
    expect(listeners).toHaveLength(12);
    const index = listeners.findIndex((week) => week.week === monday);
    return [listeners[index - 1].people, listeners[index].people];
  };
  const [before, during] = await peopleIn();
  const save = (user: string, hash: string, at: string) =>
    pool.query("INSERT INTO recording_playback_progress (user_id, audio_hash, updated_at) VALUES ($1, $2, $3)", [
      user,
      hash,
      at,
    ]);
  try {
    await pool.query("INSERT INTO users (id, updated_at) SELECT unnest($1::text[]), now()", [users]);
    // Half an hour before midnight on Sunday belongs to the week before.
    await save(users[0], hashes[0], minutes(-30));
    await save(users[1], hashes[0], minutes(30));
    await save(users[1], hashes[1], minutes(60));
    expect(await peopleIn()).toEqual([before + 1, during + 1]);
  } finally {
    await pool.query("DELETE FROM users WHERE id = ANY($1)", [users]);
  }
});

test("a link opens the transcripts that wait to be published", async ({ page }) => {
  await loginAs(page, "curator");
  await page.goto(`/catalog/${TEST_CATALOG_ID}/correction?tab=to_publish`);
  await waitForPageReady(page);
  await expect(page.locator('[aria-selected="true"], [aria-pressed="true"]').first()).toContainText(/publish/i);
});
