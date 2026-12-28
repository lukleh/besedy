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

test("a host is sent on and learns nothing", async ({ page }) => {
  await loginAs(page, "host");
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin\/people$/);
  expect((await page.request.get(API)).status()).toBe(403);
});

test("weeks run from Monday to Sunday in Prague and count a person once", async ({ page }) => {
  const users = await Promise.all((["listener", "reader"] as const).map((role) => getUserIdByEmail(ROLE_EMAILS[role])));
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
  const saved = await pool.query("SELECT * FROM recording_playback_progress WHERE user_id = ANY($1)", [users]);
  const save = (user: string, hash: string, at: string) =>
    pool.query(
      `INSERT INTO recording_playback_progress (user_id, audio_hash, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, audio_hash) DO UPDATE SET updated_at = $3`,
      [user, hash, at]
    );
  try {
    // Half an hour before midnight on Sunday belongs to the week before.
    await save(users[0], hashes[0], minutes(-30));
    await save(users[1], hashes[0], minutes(30));
    await save(users[1], hashes[1], minutes(60));
    expect(await peopleIn()).toEqual([before + 1, during + 1]);
  } finally {
    await pool.query("DELETE FROM recording_playback_progress WHERE user_id = ANY($1)", [users]);
    for (const row of saved.rows) await save(row.user_id, row.audio_hash, row.updated_at.toISOString().replace("Z", ""));
  }
});

test("a link opens the transcripts that wait to be published", async ({ page }) => {
  await loginAs(page, "curator");
  await page.goto(`/catalog/${TEST_CATALOG_ID}/correction?tab=to_publish`);
  await waitForPageReady(page);
  await expect(page.locator('[aria-selected="true"], [aria-pressed="true"]').first()).toContainText(/publish/i);
});
