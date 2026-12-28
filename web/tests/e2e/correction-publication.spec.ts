/**
 * A correction on its way to readers: two people agree on a changed segment,
 * a curator publishes it, and it shows up in the reader and in the downloaded
 * text until it is unpublished again.
 *
 * The stack has no jobs service, so the test reports the end of the index sync
 * itself, with the body `CorrectionIndexSyncReport` sends
 * (besedy/lib/internal_ingest_client.py).
 */

import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./helpers/base-test";
import { getUserIdByEmail, loginAs, pool, ROLE_EMAILS, type UserRole } from "./helpers/auth";
import { TEST_AUDIO_FILES, TEST_CATALOG_ID, TEST_USERS, URLS } from "./helpers/fixtures";
import { execInWebContainer } from "./helpers/stack";
import { TEST_TRANSCRIPTS_SUBDIR } from "../../prisma/test-data";

const FIXTURES = path.join(__dirname, "fixtures");
const JOB_SERVICE_SECRET = process.env.BESEDY_JOB_SERVICE_SECRET || "test-jobs-service-secret-12345";
/** Where the web container keeps the correction workspaces of the catalog. */
const CORRECTIONS = `/data/corrections/corrections_${TEST_CATALOG_ID}`;
const BACKEND = "faster-whisper/large-v3@silero_vad_v6@lang-cs";
const MACHINE_TEXT = ["Dobrý den.", "Začínáme."];

/**
 * A recording of its own for each run, so nothing else sees its correction:
 * a released event at its own place, the audio of a short seeded recording and
 * a batched transcript (ADR 0012) of two segments, about three seconds each.
 * The place sorts after the seeded ones, because events.spec.ts takes the first.
 */
async function createRecording() {
  const hash = randomBytes(32).toString("hex");
  const audio = TEST_AUDIO_FILES.find((file) => file.shortHash === "ab00003cab")!;
  const stagedPath = path.join(FIXTURES, "audio/audio_staged", `${hash}.wav`);
  const transcriptDir = path.join(FIXTURES, TEST_TRANSCRIPTS_SUBDIR, BACKEND, hash);
  await fs.copyFile(path.join(FIXTURES, "audio/audio_staged", `${audio.hash}.wav`), stagedPath);
  await fs.mkdir(transcriptDir, { recursive: true });
  const regions = [[0.2, 3.2], [4.4, 7.4]];
  await fs.writeFile(path.join(transcriptDir, "transcript.json"), JSON.stringify({
    meta: {
      backend: "faster-whisper",
      model: "large-v3",
      audio_filepath: `/data/audio/audio_staged/${hash}.wav`,
      duration: audio.duration,
      generation_params: {
        transcription_options: {
          clip_timestamps: regions.map(([start, end]) => ({ start: start * 16000, end: end * 16000 })),
        },
      },
    },
    segments: [{
      id: 0,
      start: 0.4,
      end: 5.4,
      text: MACHINE_TEXT.join(" "),
      confidence: null,
      words: [["Dobrý", 0.4, 0.9], ["den.", 0.9, 1.4], ["Začínáme.", 4.6, 5.4]]
        .map(([word, start, end]) => ({ word, start, end, confidence: 0.9 })),
    }],
  }));

  const adminId = await getUserIdByEmail(ROLE_EMAILS.admin);
  const { rows: [event] } = await pool.query<{ id: number; location_id: number }>(
    `WITH place AS (
       INSERT INTO locations (workflow_group_id, name, updated_at)
       VALUES ($1, 'Place of correction ' || left($2, 12), now()) RETURNING id
     ), entry AS (
       INSERT INTO catalog_entry (workflow_group_id, audio_hash, compressed_path, compressed_aac_path,
         filename, duration_hms, has_archived, has_metadata, is_actionable, is_published, updated_at)
       VALUES ($1, $2, '/data/audio/compressed/' || $3 || '.webm', '/data/audio/compressed/' || $3 || '.m4a',
         'correction.wav', '00:00:10', true, true, true, true, now())
     ), event AS (
       INSERT INTO catalog_event (workflow_group_id, title, location_id, date_year, released,
         published_notified_at, created_by, updated_by, updated_at)
       SELECT $1, 'Correction ' || left($2, 12), id, 2022, true, now(), $4, $4, now() FROM place
       RETURNING id, location_id
     ), link AS (
       INSERT INTO catalog_event_recording (event_id, workflow_group_id, audio_hash, is_primary, updated_at)
       SELECT id, $1, $2, true, now() FROM event
     )
     SELECT id, location_id FROM event`,
    [TEST_CATALOG_ID, hash, audio.hash, adminId]
  );

  const indexPointer = `${CORRECTIONS}/index-sources/${hash}.json`;
  return {
    hash,
    indexPointer,
    async remove() {
      const { rows: workspaces } = await pool.query<{ id: string }>(
        "UPDATE transcript_workspace SET reader_publication_id = NULL, search_publication_id = NULL WHERE audio_hash = $1 RETURNING id",
        [hash]
      );
      for (const { id } of workspaces) {
        // Correction rows restrict the deletion of what they belong to (ADR 0012), so they go child first.
        await pool.query("DELETE FROM transcript_publication_span WHERE publication_id IN (SELECT id FROM transcript_publication WHERE workspace_id = $1)", [id]);
        await pool.query("UPDATE transcript_span SET current_revision_id = NULL WHERE workspace_id = $1", [id]);
        for (const table of ["publication", "span_comment", "span_decision", "span_revision", "span"]) {
          await pool.query(`DELETE FROM transcript_${table} WHERE workspace_id = $1`, [id]);
        }
        await pool.query("DELETE FROM transcript_workspace WHERE id = $1", [id]);
        execInWebContainer("rm", "-rf", `${CORRECTIONS}/${id}`, indexPointer);
      }
      await pool.query("DELETE FROM catalog_event WHERE id = $1", [event.id]);
      await pool.query("DELETE FROM locations WHERE id = $1", [event.location_id]);
      await pool.query("DELETE FROM catalog_entry WHERE audio_hash = $1", [hash]);
      await fs.rm(stagedPath, { force: true });
      await fs.rm(transcriptDir, { recursive: true, force: true });
    },
  };
}

test.describe("published correction @smoke", () => {
  // Shared with correction.spec.ts and the correction page in layout.spec.ts.
  test.describe.configure({ lock: "correction" });

  test("a corrected segment reaches readers and leaves them when unpublished", async ({ browser, baseURL, request }, testInfo) => {
    test.skip(testInfo.project.name !== "Desktop Chrome", "The correction page needs a large landscape screen");
    test.setTimeout(120_000);

    const recording = await createRecording();
    const api = `/api/catalogs/${TEST_CATALOG_ID}/recordings/${recording.hash}/correction`;
    const correctionPath = `${URLS.recording(recording.hash)}/correction`;
    const corrected = `Dobrý večer, vítejte ${recording.hash.slice(0, 8)}.`;
    const objection = "V nahrávce slyším dobrý den.";
    const contexts: BrowserContext[] = [];
    const signIn = async (role: UserRole) => {
      const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
      contexts.push(context);
      const page = await context.newPage();
      await loginAs(page, role);
      return page;
    };
    // Asked again when another test accepts for the same person at the same
    // moment: one of the two first acceptances is then refused.
    const consent = (page: Page) => expect(async () => {
      const state = await (await page.request.get("/api/me/correction-consent")).json();
      expect((await page.request.post("/api/me/correction-consent", {
        data: { termsVersion: state.consent.version },
      })).ok()).toBeTruthy();
    }).toPass({ timeout: 10_000 });
    /** Load the page anew and select the segment the two disagree about. */
    const openSegment = async (page: Page, text: string) => {
      await page.goto(correctionPath);
      await expect(page.getByTestId("correction-span-audio")).toBeVisible({ timeout: 20000 });
      await page.locator("aside").getByRole("button", { name: /^0:00/ }).click();
      await expect(page.getByRole("textbox").first()).toHaveValue(text);
    };
    /** Click one of the decision buttons and wait until the server has it. */
    const decide = async (page: Page, testId: string) => {
      // Neither the segment's history, read from the same address, nor the
      // note, which is sent on its own before a disapproval.
      const saved = page.waitForResponse((response) =>
        response.request().method() === "POST" && /\/correction\/spans\/[^/]+$/.test(response.url()));
      await page.getByTestId(testId).click();
      expect((await saved).status()).toBe(200);
    };
    const listenAndApprove = async (page: Page) => {
      const approve = page.getByTestId("correction-approve");
      await expect(approve).toBeDisabled();
      await page.getByTestId("correction-span-audio").getByRole("button", { name: /^(Přehrát úsek|Play span)$/ }).click();
      await expect(approve).toBeEnabled({ timeout: 30000 });
      await decide(page, "correction-approve");
    };
    /** The last thing the index-sync job does; like the job, it has the secret and no session. */
    const reportIndexSync = async (operation: "publish" | "withdraw", operationToken: string, transcriptPath: string) => {
      const response = await request.post("/api/internal/correction/index-sync/complete", {
        headers: { Authorization: `Bearer ${JOB_SERVICE_SECRET}` },
        data: {
          catalogId: TEST_CATALOG_ID,
          audioHash: recording.hash,
          operation,
          operationToken,
          status: "SUCCEEDED",
          transcriptFingerprint: randomBytes(32).toString("hex"),
          transcriptPath,
          indexDir: `/data/rag/index_${randomUUID()}`,
          errorCode: null,
          errorMessage: null,
        },
      });
      expect(response.ok(), await response.text()).toBeTruthy();
      return (await response.json()).outcome as string;
    };

    try {
      // A workspace starts only once the catalog has its own guide.
      const superadmin = await signIn("superadmin");
      expect((await superadmin.request.put(`/api/catalogs/${TEST_CATALOG_ID}/correction-guide`, {
        data: { body: "# Návod\n\nPište, co zaznělo." },
      })).ok()).toBeTruthy();

      const first = await signIn("corrector");
      const second = await signIn("host");
      await consent(first);
      await consent(second);
      expect((await first.request.post(api, { data: {} })).ok()).toBeTruthy();

      // The first corrector rewrites a segment, listens to it and approves;
      // the text is there when the page is loaded again.
      await openSegment(first, MACHINE_TEXT[0]);
      await first.getByRole("textbox").first().fill(corrected);
      await listenAndApprove(first);
      await openSegment(first, corrected);

      // The second one disagrees and says why; the first one finds it there.
      await openSegment(second, corrected);
      await second.getByTestId("correction-disapprove-open").click();
      await second.getByTestId("correction-note").getByRole("textbox").fill(objection);
      await decide(second, "correction-disapprove");
      await openSegment(first, corrected);
      const disagreement = first.getByTestId("correction-objection");
      await expect(disagreement).toContainText(TEST_USERS.host.name);
      await expect(disagreement).toContainText(objection);
      await expect(first.locator("aside").getByRole("button", { name: /^0:00/ })).toContainText(/Needs attention|Vyžaduje pozornost/);

      // Convinced after all, the second one takes it back and approves.
      await openSegment(second, corrected);
      await decide(second, "correction-withdraw");
      await openSegment(second, corrected);
      await listenAndApprove(second);

      // The other segment is approved as it is; only the change needs the page.
      const { spans } = await (await first.request.get(`${api}/spans`)).json() as {
        spans: Array<{ id: string; revisionId: string }>;
      };
      expect(spans).toHaveLength(MACHINE_TEXT.length);
      for (const page of [first, second]) {
        expect((await page.request.post(`${api}/spans/${spans[1].id}`, {
          data: {
            action: "approve",
            expectedRevisionId: spans[1].revisionId,
            playback: { heardFraction: 1, minPlaybackRate: 1, maxPlaybackRate: 1 },
          },
        })).ok()).toBeTruthy();
      }

      // Publishing waits for the search index, so readers see nothing yet.
      const curator = await signIn("curator");
      await curator.goto(correctionPath);
      await curator.getByRole("button", { name: /^(Publish transcript|Zveřejnit přepis)$/ }).click();
      await expect(curator.getByTestId("publication-error")).toContainText("INDEX_SYNC_SUBMIT_FAILED", { timeout: 30000 });
      const reader = await signIn("reader");
      const openRecording = async (page: Page) => {
        await page.goto(URLS.recording(recording.hash));
        await expect(page.getByTestId("audio-play-button").first()).toBeVisible();
      };
      const segments = reader.locator("[data-segment-index]");
      const inProgress = reader.getByRole("heading", { name: /^(Transcript check in progress|Probíhá kontrola přepisu)$/ });
      await openRecording(reader);
      await expect(inProgress).toBeVisible();
      await expect(segments).toHaveCount(0);

      // The job indexes the text that publishing left a pointer to.
      const pointer = JSON.parse(execInWebContainer("cat", recording.indexPointer)) as {
        publication_id: string;
        transcript_path: string;
      };
      expect(await reportIndexSync("publish", pointer.publication_id, `/data/corrections/${pointer.transcript_path}`))
        .toBe("published");

      await openRecording(reader);
      await expect(segments.filter({ hasText: corrected })).toHaveCount(1);
      // A reader may not take the text out, so the host downloads it.
      await openRecording(second);
      await second.getByRole("button", { name: /^(Download transcript|Stáhnout přepis)$/ }).click();
      const [download] = await Promise.all([
        second.context().waitForEvent("download"),
        second.getByRole("menuitem", { name: /^(Plain text|Prostý text)$/ }).click(),
      ]);
      expect(await fs.readFile(await download.path(), "utf-8")).toContain(corrected);

      // Unpublishing hides it from readers and gives search the machine text back.
      await curator.goto(correctionPath);
      await curator.getByRole("button", { name: /^(Unpublish|Zrušit zveřejnění)$/ }).click();
      await expect(curator.getByTestId("unpublish-pending")).toBeVisible({ timeout: 30000 });
      const { rows: [{ token }] } = await pool.query<{ token: string }>(
        "SELECT search_withdrawal_id AS token FROM transcript_workspace WHERE audio_hash = $1",
        [recording.hash]
      );
      expect(await reportIndexSync(
        "withdraw", token,
        `/data/text/${TEST_TRANSCRIPTS_SUBDIR}/${BACKEND}/${recording.hash}/transcript.json`
      )).toBe("withdrawn");
      await openRecording(reader);
      await expect(inProgress).toBeVisible();
      await expect(segments).toHaveCount(0);
    } finally {
      for (const context of contexts) await context.close();
      await recording.remove();
    }
  });
});
