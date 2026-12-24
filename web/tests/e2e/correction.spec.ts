/**
 * The correction page under the ADR 0012 data contract: consent, starting from
 * a batched machine transcript, the speech strip with speech the model wrote
 * nothing for, flags, empty spans and playback controls.
 *
 * Recording ab00004dab has a faster-whisper transcript in the production shape
 * (see tests/e2e/scripts/generate-transcripts.ts), so a workspace can start.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "./helpers/base-test";
import { loginAs } from "./helpers/auth";
import { TEST_AUDIO_FILES, TEST_CATALOG_ID } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";
import { TEST_USERS } from "../../prisma/test-data";

const recording = TEST_AUDIO_FILES.find((file) => file.shortHash === "ab00004dab")!;
const correctionPath = `/catalog/${TEST_CATALOG_ID}/recording/${recording.hash}/correction`;
const api = `/api/catalogs/${TEST_CATALOG_ID}/recordings/${recording.hash}/correction`;

async function acceptConsent(page: Page) {
  const state = await (await page.request.get("/api/me/correction-consent")).json();
  if (!state.consent.accepted) {
    expect((await page.request.post("/api/me/correction-consent", {
      data: { termsVersion: state.consent.version },
    })).ok()).toBeTruthy();
  }
}

/** Sign in as a superadmin with the guide, the consent and the workspace in place. */
async function openWorkspace(page: Page) {
  await loginAs(page, "superadmin");
  expect((await page.request.put(`/api/catalogs/${TEST_CATALOG_ID}/correction-guide`, {
    data: { body: "# Návod\n\nPište, co zaznělo." },
  })).ok()).toBeTruthy();
  await acceptConsent(page);
  if (!(await (await page.request.get(api)).json()).workspace) {
    expect((await page.request.post(api, { data: {} })).ok()).toBeTruthy();
  }
}

test.describe("transcript correction", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  // The tests work in the one workspace of this recording; side by side, each
  // would see the others' presence and decisions.
  test.describe.configure({ mode: "serial" });

  test("a corrector consents, starts and works through spans @smoke", async ({ page, browser, baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== "Desktop Chrome", "The correction page needs a large landscape screen");
    test.setTimeout(90_000);

    // A workspace starts only once the catalog has its own guide.
    await loginAs(page, "superadmin");
    const guide = await page.request.put(`/api/catalogs/${TEST_CATALOG_ID}/correction-guide`, {
      data: { body: "# Návod\n\nPište, co zaznělo." },
    });
    expect(guide.ok()).toBeTruthy();

    await loginAs(page, "curator");
    await page.goto(correctionPath);
    await waitForPageReady(page);

    // A retried run may find consent given or the workspace started, so wait
    // for whichever state the page is in rather than assume the first one.
    const consent = page.getByTestId("correction-consent");
    const start = page.getByRole("button", { name: /Začít kontrolu přepisu|Start transcript check/ });
    const strip = page.getByTestId("correction-span-audio");
    await expect(consent.or(start).or(strip)).toBeVisible({ timeout: 20000 });
    if (await consent.isVisible()) {
      await expect(consent).toContainText(/trénování/);
      await consent.getByRole("button", { name: /Souhlasím|I agree/ }).click();
      await expect(start.or(strip)).toBeVisible({ timeout: 20000 });
    }
    if (await start.isVisible()) {
      await start.click();
    }
    await expect(strip).toBeVisible({ timeout: 20000 });
    const spanList = page.locator("aside");
    const spanResponse = await page.request.get(`/api/catalogs/${TEST_CATALOG_ID}/recordings/${recording.hash}/correction/spans`);
    expect(spanResponse.ok()).toBeTruthy();
    const { spans } = await spanResponse.json() as {
      spans: Array<{ id: string; startSeconds: number; endSeconds: number }>;
    };
    await spanList.getByRole("button", { name: /^0:00/ }).first().click();
    await expect(page.getByRole("textbox").first()).toHaveValue("Dobrý den, vítejte.");
    // Moving between segments never writes the address; sharing is the button's job.
    await expect(page).toHaveURL((url) => !url.searchParams.has("segment"));
    const audio = page.locator("audio").first();
    const spanControls = page.getByTestId("correction-span-audio");
    await expect(page.locator("audio")).toHaveCount(1);
    await expect(page.getByTestId("audio-play-button")).toHaveCount(0);
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
    await expect(page.getByTestId("sleep-timer-button")).toHaveCount(0);

    // The segment has its own precise, keyboard-accessible timeline and
    // volume controls; moving its paused position must not start playback.
    const seek = page.getByTestId("correction-span-seek").getByRole("slider");
    await seek.focus();
    await seek.press("End");
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBe(spans[0].endSeconds);
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
    await seek.press("Home");
    await seek.press("ArrowRight");
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeCloseTo(spans[0].startSeconds + 0.1, 2);
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
    const volume = page.getByTestId("correction-volume").getByRole("slider");
    await volume.focus();
    await volume.press("Home");
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.volume)).toBe(0);
    await page.getByTestId("correction-mute").click();
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.volume)).toBeGreaterThan(0);
    await volume.focus();
    await volume.press("End");
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.volume)).toBe(1);
    await seek.focus();
    await seek.press("Home");
    await testInfo.attach("correction-segment-player", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });

    await spanControls.getByRole("button", { name: /^(Přehrát úsek|Play span)$/ }).click();
    const pauseSpan = spanControls.getByRole("button", { name: /Pozastavit úsek|Pause span/ });
    await expect(pauseSpan).toBeVisible();
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0.2);
    await pauseSpan.click();
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
    const pausedAt = await audio.evaluate((element: HTMLAudioElement) => element.currentTime);
    await spanControls.getByRole("button", { name: /Pokračovat v úseku|Resume span/ }).click();
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(pausedAt);

    // The second span holds a region the model wrote nothing for.
    await spanList.getByRole("button", { name: /^0:10/ }).first().click();
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
    await expect(page.getByRole("textbox").first()).toHaveValue("Dnes budeme mluvit.");
    await expect(page.getByTestId("correction-region-without-text")).toHaveCount(1);
    await expect(page.getByTestId("correction-speech-without-text")).toBeVisible();
    await expect(page).toHaveURL((url) => !url.searchParams.has("segment"));

    // Share a canonical link without the current page's return target or hash.
    await page.evaluate((backTo) => {
      const url = new URL(window.location.href);
      url.searchParams.set("backTo", backTo);
      url.hash = "notes";
      window.history.replaceState(null, "", url);
    }, `/catalog/${TEST_CATALOG_ID}/correction`);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(page.url()).origin,
    });
    await page.evaluate(() => navigator.clipboard.writeText(""));
    // A desktop pointer copies the link rather than opening a share sheet.
    await page.getByRole("button", { name: /^(Sdílet segment|Share segment)$/ }).click();
    const sharedPath = `${correctionPath}?${new URLSearchParams({ segment: spans[1].id })}`;
    const expectedSharedUrl = new URL(sharedPath, page.url()).href;
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expectedSharedUrl);
    const sharedUrl = await page.evaluate(() => navigator.clipboard.readText());

    // A fresh page shares authentication, but has no editor state to select
    // the segment for it. The URL must select it and leave playback paused.
    const linkedPage = await page.context().newPage();
    try {
      await linkedPage.goto(sharedUrl);
      await expect(linkedPage.getByTestId("correction-span-audio")).toBeVisible({ timeout: 20000 });
      await expect(linkedPage.getByRole("textbox").first()).toHaveValue("Dnes budeme mluvit.");
      // Once open, the link leaves the address so it cannot go stale.
      await expect(linkedPage).toHaveURL((url) => !url.searchParams.has("segment"));
      const linkedAudio = linkedPage.locator("audio").first();
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBe(spans[1].startSeconds);
      // Seeking away and back before the first seek is done can leave Chromium
      // seeking forever on a page that has just loaded. These keys come faster
      // than a person's, so each seek is left to finish first.
      const seekDone = () => expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.seeking)).toBe(false);
      await seekDone();

      // Space restarts a finished segment, and seeking to its end while
      // playing still stops there instead of spilling into another segment.
      const linkedSeek = linkedPage.getByTestId("correction-span-seek").getByRole("slider");
      await linkedSeek.focus();
      await linkedSeek.press("End");
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBe(spans[1].endSeconds);
      await seekDone();
      await linkedSeek.blur();
      await linkedPage.keyboard.press("Space");
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(false);
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeLessThan(spans[1].startSeconds + 1);
      await seekDone();
      await linkedSeek.focus();
      await linkedSeek.press("End");
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBe(spans[1].endSeconds);

      const missingId = "00000000-0000-4000-8000-000000000000";
      await linkedPage.goto(`${correctionPath}?segment=${missingId}`);
      const missingLink = linkedPage.getByRole("alert").filter({
        hasText: /Odkazovaný segment v této kontrole přepisu neexistuje|The linked segment does not exist in this transcript check/,
      });
      await expect(missingLink).toBeVisible();
      await expect(linkedPage.locator("textarea")).toHaveCount(0);
      await expect(linkedPage.getByTestId("correction-span-audio")).toHaveCount(0);
      await expect(linkedPage).toHaveURL((url) => url.searchParams.get("segment") === missingId);
      await missingLink.getByRole("button", { name: /Pokračovat v kontrole přepisu|Continue the transcript check/ }).click();
      await expect(linkedPage.getByTestId("correction-span-audio")).toBeVisible();
      await expect(linkedPage.getByRole("textbox").first()).toBeVisible();
      await expect(linkedPage).toHaveURL((url) => !url.searchParams.has("segment"));
      await expect.poll(() => linkedAudio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true);
    } finally {
      await linkedPage.close();
    }

    // No session is copied into this context: sign-in must retain the exact
    // recording and segment as its callback rather than return to the catalog.
    const signedOutContext = await browser.newContext();
    try {
      const signedOutPage = await signedOutContext.newPage();
      await signedOutPage.goto(sharedUrl);
      await expect(signedOutPage).toHaveURL((url) => url.pathname === "/auth/signin");
      const callback = new URL(new URL(signedOutPage.url()).searchParams.get("callbackUrl")!, sharedUrl);
      expect(callback.pathname).toBe(correctionPath);
      expect(callback.searchParams.get("segment")).toBe(spans[1].id);
    } finally {
      await signedOutContext.close();
    }

    // Unsubmitted work survives both span navigation and a page reload, and
    // remains local: saving a draft must never approve text on the server.
    const editor = page.getByRole("textbox").first();
    // A note goes with a disapproval, which needs a first pass by somebody
    // else: another corrector approves this span, and the editor reloads to
    // see it. The note box then opens from "Disapprove" and stays open on a
    // span that has a note being written.
    const otherContext = await browser.newContext({ baseURL });
    try {
      const other = await otherContext.newPage();
      await loginAs(other, "superadmin");
      const consentState = await (await other.request.get("/api/me/correction-consent")).json();
      if (!consentState.consent.accepted) {
        expect((await other.request.post("/api/me/correction-consent", {
          data: { termsVersion: consentState.consent.version },
        })).ok()).toBeTruthy();
      }
      const current = await (await other.request.get(`/api/catalogs/${TEST_CATALOG_ID}/recordings/${recording.hash}/correction/spans`)).json();
      if (!current.spans[1].approverIds.length) {
        expect((await other.request.post(`/api/catalogs/${TEST_CATALOG_ID}/recordings/${recording.hash}/correction/spans/${spans[1].id}`, {
          data: {
            action: "approve",
            expectedRevisionId: current.spans[1].revisionId,
            playback: { heardFraction: 1, minPlaybackRate: 1, maxPlaybackRate: 1 },
          },
        })).ok()).toBeTruthy();
      }
    } finally {
      await otherContext.close();
    }
    await page.reload();
    await expect(strip).toBeVisible({ timeout: 20000 });
    await spanList.getByRole("button", { name: /^0:10/ }).first().click();
    const note = page.getByTestId("correction-note");
    const openNote = async () => {
      if (!(await note.isVisible())) await page.getByTestId("correction-disapprove-open").click();
      await expect(note).toBeVisible();
    };
    const comment = note.getByRole("textbox");
    await editor.fill("Rozpracovaná oprava.");
    await openNote();
    await comment.fill("Ověřit jméno.");
    await spanList.getByRole("button", { name: /^0:00/ }).first().click();
    await spanList.getByRole("button", { name: /^0:10/ }).first().click();
    await expect(editor).toHaveValue("Rozpracovaná oprava.");
    await expect(comment).toHaveValue("Ověřit jméno.");
    // Drafts are stored, so the reload asks nothing.
    await page.reload();
    await expect(strip).toBeVisible({ timeout: 20000 });
    await spanList.getByRole("button", { name: /^0:10/ }).first().click();
    await expect(editor).toHaveValue("Rozpracovaná oprava.");
    await expect(comment).toHaveValue("Ověřit jméno.");
    const stored = await page.request.get(`/api/catalogs/${TEST_CATALOG_ID}/recordings/${recording.hash}/correction/spans`);
    expect((await stored.json()).spans[1].text).toBe("Dnes budeme mluvit.");
    await editor.fill("Dnes budeme mluvit.");
    await comment.fill("");

    // When browser storage is full, the app still owns drafts while the
    // responsive layout or client-side navigation unmounts the editor.
    const restoreStorage = await page.evaluateHandle(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("besedy-correction-drafts:")) {
          throw new DOMException("Storage full", "QuotaExceededError");
        }
        return setItem.call(this, key, value);
      };
      return () => { Storage.prototype.setItem = setItem; };
    });
    try {
      await editor.fill("Oprava v paměti.");
      await openNote();
      await comment.fill("Poznámka v paměti.");
      await page.setViewportSize({ width: 800, height: 1000 });
      await expect(strip).toHaveCount(0);
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(strip).toBeVisible();
      await spanList.getByRole("button", { name: /^0:10/ }).first().click();
      await expect(editor).toHaveValue("Oprava v paměti.");
      await expect(comment).toHaveValue("Poznámka v paměti.");

      await page.getByTestId("header-back").click();
      await expect(page).toHaveURL(`/catalog/${TEST_CATALOG_ID}/correction`);
      await page.locator(`a[href="${correctionPath}"]`).first().click();
      await expect(strip).toBeVisible();
      await spanList.getByRole("button", { name: /^0:10/ }).first().click();
      await expect(editor).toHaveValue("Oprava v paměti.");
      await expect(comment).toHaveValue("Poznámka v paměti.");
      await editor.fill("Dnes budeme mluvit.");
      await comment.fill("");
    } finally {
      await restoreStorage.evaluate((restore) => restore());
      await restoreStorage.dispose();
    }

    // A flag toggles, and shows its new state once the server has it.
    const unclear = page.getByTestId("correction-flag-UNCLEAR");
    if (!(await unclear.isVisible())) await page.getByTestId("correction-flags-toggle").click();
    const wasSet = (await unclear.getAttribute("aria-pressed")) === "true";
    await unclear.click();
    await expect(unclear).toHaveAttribute("aria-pressed", wasSet ? "false" : "true");

    // Slowing down cycles the playback rate.
    const rate = page.getByTestId("correction-rate");
    await expect(rate).toHaveText(/1×/);
    await rate.click();
    await expect(rate).toHaveText(/0[,.]8×/);
    // Back to 1× so the approval below reports an unslowed playback.
    await rate.click();
    await expect(rate).toHaveText(/0[,.]6×/);
    await rate.click();
    await expect(rate).toHaveText(/1×/);

    // A span with nothing written asks whether anything was said.
    await spanList.getByRole("button", { name: /^0:49/ }).first().click();
    await expect(page.getByTestId("correction-empty-span")).toBeVisible();
    await expect(page.getByRole("button", { name: /Nic tu nezaznělo|No speech here/ })).toBeVisible();

    // Approving waits until most of the span was heard, then reports the
    // playback; the server refuses an approval without a report.
    await spanList.getByRole("button", { name: /^0:00/ }).first().click();
    await expect(page.getByRole("textbox").first()).toHaveValue("Dobrý den, vítejte.");
    // A repeated run finds its own approval here and takes it back first.
    const withdraw = page.getByTestId("correction-withdraw");
    if (await withdraw.isVisible()) {
      await withdraw.click();
      await expect(withdraw).toHaveCount(0);
    }
    const approve = page.getByTestId("correction-approve");
    await expect(approve).toBeDisabled();
    // Selecting a span only prepares it. Start its ten seconds explicitly.
    await spanControls.getByRole("button", { name: /^(Přehrát úsek|Play span)$/ }).click();
    await expect(approve).toBeEnabled({ timeout: 30000 });
    const approved = page.waitForResponse(
      (response) => response.url().includes("/correction/spans/") && response.request().method() === "POST"
    );
    await approve.click();
    const response = await approved;
    expect(response.status()).toBe(200);
    const body = response.request().postDataJSON() as {
      action: string;
      playback: { heardFraction: number; minPlaybackRate: number; maxPlaybackRate: number };
    };
    expect(body).toMatchObject({
      action: "approve",
      playback: { minPlaybackRate: 1, maxPlaybackRate: 1 },
    });
    expect(body.playback.heardFraction).toBeGreaterThanOrEqual(0.9);

    // An administrator sees who did that and what now waits for a second
    // person; who may open the page is covered in admin-corrections.spec.ts.
    const adminOverviewUrl = "/api/admin/corrections";
    await loginAs(page, "superadmin");
    await page.goto("/admin/corrections");
    await expect(page.getByTestId("correction-admin-summary")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("correction-admin-person").first()).toBeVisible();
    await expect(
      page.getByTestId("correction-admin-recording").locator(`a[href="${correctionPath}"]`)
    ).toBeVisible();
    const overview = await (await page.request.get(adminOverviewUrl)).json() as {
      people: Array<{ approvedSeconds7d: number; waitingSeconds: number }>;
    };
    expect(overview.people.some((person) => person.approvedSeconds7d > 0 && person.waitingSeconds > 0)).toBe(true);
  });

  test("two correctors see where each other is", async ({ page, browser, baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== "Desktop Chrome", "The correction page needs a large landscape screen");
    test.setTimeout(90_000);

    // Self-sufficient: the guide, both consents and the workspace exist
    // whether or not the test above has run.
    await openWorkspace(page);
    // Somebody whose browser was closed without leaving lingers for the
    // presence window; an earlier run must not be mistaken for company.
    const { workspace } = await (await page.request.get(api)).json() as { workspace: { id: string } };
    expect((await page.request.delete(`${api}/presence?workspace=${workspace.id}`)).status()).toBe(204);
    // A page showing some other workspace is not in this one.
    expect((await page.request.put(`${api}/presence`, {
      data: { workspaceId: "00000000-0000-4000-8000-000000000000", spanId: null, editing: false },
    })).status()).toBe(409);
    await loginAs(page, "corrector");
    await acceptConsent(page);

    await page.goto(correctionPath);
    const spanAudio = page.getByTestId("correction-span-audio");
    await expect(spanAudio).toBeVisible({ timeout: 20000 });
    await page.locator("aside").getByRole("button", { name: /^0:00/ }).first().click();
    // People are told apart by name: whoever the test above left behind
    // lingers for the presence window and is not this test's business.
    const second = TEST_USERS.superadmin.name;
    const badge = (target: typeof page, name: string) =>
      target.getByTestId("correction-strip-presence").getByTestId("correction-person-chip").filter({ hasText: name });
    const note = page.getByTestId("correction-presence-note").filter({ hasText: second });
    const onOverview = page.getByTestId("correction-overview-present").filter({ hasText: second });
    await expect(badge(page, second)).toHaveCount(0);

    const otherContext = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
    try {
      const other = await otherContext.newPage();
      await loginAs(other, "superadmin");
      await other.goto(correctionPath);
      await expect(other.getByTestId("correction-span-audio")).toBeVisible({ timeout: 20000 });
      await other.locator("aside").getByRole("button", { name: /^0:10/ }).first().click();

      // The second person sees the first at once; the first learns of the
      // second with the next heartbeat.
      await expect(badge(other, TEST_USERS.corrector.name)).toHaveCount(1);
      const marker = badge(page, second);
      await expect(marker).toHaveCount(1, { timeout: 45_000 });
      await expect(marker).not.toHaveAttribute("data-editing");
      await expect(note).toHaveCount(0);

      // Unsaved wording turns the badge into a warning on that segment.
      await other.getByRole("textbox").first().fill("Rozepsaná oprava druhého kontrolora.");
      await page.locator("aside").getByRole("button", { name: /^0:10/ }).first().click();
      await expect(note).toContainText(
        /právě upravuje tento segment|is editing this segment right now/,
        { timeout: 45_000 }
      );
      await expect(marker).toHaveAttribute("data-editing", "true");

      // The overview says who is where, without opening the recording.
      await page.goto(`/catalog/${TEST_CATALOG_ID}/correction`);
      await expect(onOverview).toContainText(/0:10/, { timeout: 20000 });

      // Leaving the page takes the person out well before the presence
      // window ends. A heartbeat already under way can land after the
      // goodbye, so the overview is asked again rather than once.
      await other.getByTestId("header-back").click();
      await expect(other).toHaveURL(`/catalog/${TEST_CATALOG_ID}/correction`);
      await expect(async () => {
        await page.reload();
        await expect(page.getByRole("list").first()).toBeVisible();
        await expect(onOverview).toHaveCount(0, { timeout: 2000 });
      }).toPass({ timeout: 40_000 });
    } finally {
      await otherContext.close();
    }
  });

  test("a segment started just before its end stops there by itself", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "Desktop Chrome", "The correction page needs a large landscape screen");
    test.setTimeout(90_000);

    await openWorkspace(page);
    const { spans } = await (await page.request.get(`${api}/spans`)).json() as {
      spans: Array<{ id: string; startSeconds: number; endSeconds: number }>;
    };
    const { id, startSeconds, endSeconds } = spans[1];

    // Opening the segment by its link takes the audio straight to its start.
    await page.goto(`${correctionPath}?segment=${id}`);
    const spanControls = page.getByTestId("correction-span-audio");
    await expect(spanControls).toBeVisible({ timeout: 20000 });
    const audio = page.locator("audio").first();
    const position = () => audio.evaluate((element: HTMLAudioElement) => ({
      currentTime: element.currentTime,
      paused: element.paused,
      seeking: element.seeking,
    }));
    await expect.poll(position).toEqual({ currentTime: startSeconds, paused: true, seeking: false });
    // The recording goes on, so nothing but the player can stop at the end.
    expect(await audio.evaluate((element: HTMLAudioElement) => element.duration)).toBeGreaterThan(endSeconds + 5);

    await audio.evaluate((element: HTMLAudioElement, time) => { element.currentTime = time; }, endSeconds - 0.1);
    await expect.poll(async () => (await position()).seeking).toBe(false);
    const resume = spanControls.getByRole("button", { name: /Pokračovat v úseku|Resume span/ });
    await expect(resume).toBeVisible();

    // The browser reports the time only about four times a second. When the
    // first report comes after the end, the player moves back to the end, which
    // hides that it stopped late. Hold the reports back, so that only the check
    // the player makes on every frame can stop the segment.
    await page.evaluate(() => {
      document.addEventListener("timeupdate", (event) => event.stopImmediatePropagation(), true);
    });
    await resume.click();
    await expect.poll(position).toEqual({ currentTime: endSeconds, paused: true, seeking: false });
  });
});
