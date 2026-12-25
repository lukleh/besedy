/**
 * A person's own bookmarks: written while listening, found again on the
 * Bookmarks page, played from, changed and deleted.
 */
import { test, expect } from "./helpers/base-test";
import { createUser, deleteUser, loginAsEmail } from "./helpers/auth";
import { FIRST_RECORDING, LONG_RECORDING, URLS } from "./helpers/fixtures";
import {
  expectPlaybackAdvances,
  playbackPosition,
  waitForAudioLength,
  waitForPageReady,
} from "./helpers/navigation";

const people: string[] = [];

async function newReader(): Promise<string> {
  const email = await createUser("reader");
  people.push(email);
  return email;
}

test.beforeEach(({ context }) => waitForAudioLength(context));

test.afterEach(async () => {
  await Promise.all(people.splice(0).map(deleteUser));
});

test("a bookmark with a note is found again, played from, changed and deleted", async ({ page }) => {
  await loginAsEmail(page, await newReader());
  const bookmark = page.getByTestId("bookmark-item");
  const comment = page.getByTestId("bookmark-comment-input");
  // The player has the button twice, for narrow and wide screens.
  const add = page.getByTestId("audio-bookmark").filter({ visible: true });

  // Two recordings, so that the filter below has something to leave out.
  await page.goto(URLS.recording(FIRST_RECORDING.hash));
  await waitForPageReady(page);
  await add.click();
  await comment.fill("The other recording");
  await page.getByTestId("bookmark-save").click();
  await expect(bookmark).toHaveCount(1);

  await page.goto(URLS.recording(LONG_RECORDING.hash));
  await waitForPageReady(page);
  await page.locator('[data-segment-index="4"]').getByRole("button", { name: /^Seek to/ }).click();
  await expect.poll(() => playbackPosition(page)).toBe(20);
  await add.click();
  await comment.fill("Come back to this");
  await page.getByTestId("bookmark-save").click();
  await expect(bookmark).toContainText("Come back to this");

  // The server has it, together with what was being said.
  await page.reload();
  await expect(bookmark).toHaveCount(1);
  await expect(bookmark).toContainText("Come back to this");
  await expect(bookmark).toContainText("To je velmi zajímavý pohled na věc.");
  await expect(bookmark.getByTestId("bookmark-seek")).toHaveText("00:00:20");

  await page.getByRole("link", { name: "All bookmarks" }).click();
  await expect(page).toHaveURL(/\/bookmarks/);
  await expect(bookmark).toHaveCount(2);
  await page.getByTestId("bookmarks-filter").fill("COME BACK");
  await expect(bookmark).toHaveCount(1);
  await expect(bookmark).toContainText("Come back to this");

  await bookmark.getByTestId("bookmark-open").click();
  await expect(page).toHaveURL(new RegExp(`/recording/${LONG_RECORDING.hash}`));
  // It starts by itself, at the bookmarked moment.
  await expect.poll(() => playbackPosition(page)).toBeGreaterThanOrEqual(20);
  expect(await playbackPosition(page)).toBeLessThan(40);
  await expectPlaybackAdvances(page);

  await page.getByTestId("header-back").click();
  await expect(page).toHaveURL(/\/bookmarks/);
  const original = bookmark.filter({ hasText: "Come back to this" });
  const changed = bookmark.filter({ hasText: "Heard it again" });
  await original.getByTestId("bookmark-edit").click();
  await comment.fill("Heard it again");
  await page.getByTestId("bookmark-save").click();
  // Closed once it is saved; until then, its text would pass for the note.
  await expect(comment).toHaveCount(0);
  await expect(changed).toHaveCount(1);
  await page.reload();
  await expect(changed).toHaveCount(1);
  await expect(original).toHaveCount(0);

  await changed.getByTestId("bookmark-delete").click();
  await page.getByTestId("bookmark-delete-confirm").click();
  await expect(bookmark).toHaveCount(1);
  await page.reload();
  await expect(bookmark).toHaveCount(1);
  await expect(bookmark).toContainText("The other recording");

  // Nobody else sees them.
  await loginAsEmail(page, await newReader());
  await page.goto("/bookmarks");
  await expect(page.getByTestId("bookmarks-empty")).toBeVisible();
});
