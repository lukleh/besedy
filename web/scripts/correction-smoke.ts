/**
 * End-to-end smoke check for human transcript correction.
 *
 * The unit tests cover each piece against mocks; this drives the whole path
 * against a real database and a real corrections tree, because the parts most
 * likely to be wrong are the seams — the partial unique indexes, the workspace
 * lock, the atomic edit-and-approve, the frozen source on disk, the artifacts
 * the publication job writes and the pointer the Python index build reads.
 *
 * It creates its own catalog, users, recording and data root, so point it at a
 * throwaway database rather than a real one:
 *
 *   docker run -d --name besedy-correction-smoke \
 *     -e POSTGRES_PASSWORD=test -e POSTGRES_DB=besedy_check \
 *     -p 55432:5432 postgres:18-bookworm
 *   DATABASE_URL=postgresql://postgres:test@localhost:55432/besedy_check \
 *     npx prisma migrate deploy
 *   DATABASE_URL=postgresql://postgres:test@localhost:55432/besedy_check \
 *     npm run test:correction-smoke
 *
 * It prints the corrections root it wrote, so the Python side can be checked
 * against the same tree with `discover_transcript_sources`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "besedy-correction-"));
const dataDir = path.join(root, "data");
const transcriptsDir = path.join(dataDir, "transcripts");
const correctionsDir = path.join(dataDir, "corrections");
const stagedAudioDir = path.join(dataDir, "audio", "audio_staged");
fs.mkdirSync(transcriptsDir, { recursive: true });
fs.mkdirSync(correctionsDir, { recursive: true });
fs.mkdirSync(stagedAudioDir, { recursive: true });

const SAMPLE_RATE = 16000;
const seconds = (value: number) => Math.round(value * SAMPLE_RATE);

/** A silent 16 kHz mono WAV standing in for staged audio; only its bytes are fingerprinted. */
function writeStagedAudio(audioHash: string, durationSeconds: number): string {
  const samples = seconds(durationSeconds);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples * 2, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples * 2, 40);
  const filePath = path.join(stagedAudioDir, `${audioHash}.wav`);
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.alloc(samples * 2)]));
  return filePath;
}

// Unique per run, so the script can be run repeatedly against the same
// throwaway database instead of failing on the second attempt.
const now = new Date();
const CATALOG_ID = [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, "0"),
  String(now.getDate()).padStart(2, "0"),
  "_",
  String(now.getHours()).padStart(2, "0"),
  String(now.getMinutes()).padStart(2, "0"),
  String(now.getSeconds()).padStart(2, "0"),
].join("");
process.env.BESEDY_ARCHIVE_ID = CATALOG_ID;
const AUDIO_HASH = createHash("sha256").update(randomUUID()).digest("hex");
const BACKEND_WORKFLOW = "faster-whisper";
const BACKEND_MODEL = "large-v3@silero_vad_v6@lang-cs";
const BACKEND = `${BACKEND_WORKFLOW}/${BACKEND_MODEL}`;
process.env.RAG_BACKEND_KEY = BACKEND;

const machineDir = path.join(transcriptsDir, `transcripts_${CATALOG_ID}`, BACKEND_WORKFLOW, BACKEND_MODEL, AUDIO_HASH);
fs.mkdirSync(machineDir, { recursive: true });
fs.writeFileSync(
  path.join(machineDir, "transcript.json"),
  JSON.stringify(
    {
      meta: {
        backend: "faster-whisper",
        model: "large-v3",
        audio_filepath: writeStagedAudio(AUDIO_HASH, 13),
        duration: 13,
        // One decoded chunk of two VAD regions separated by a 1 s pause, so
        // ADR 0012 cuts it into two spans of 5 s and 7 s.
        generation_params: {
          beam_size: 5,
          transcription_options: {
            clip_timestamps: [
              { start: seconds(0), end: seconds(5) },
              { start: seconds(6), end: seconds(13) },
            ],
          },
        },
        transcript_text: "Dobry den vsichni. Vitejte na besede.",
        num_segments: 1,
        num_words: 6,
      },
      segments: [
        {
          start: 0.2,
          end: 12.4,
          text: "Dobry den vsichni. Vitejte na besede.",
          words: [
            { word: "Dobry", start: 0.2, end: 0.6, confidence: 0.7 },
            { word: "den", start: 0.6, end: 0.9, confidence: 0.7 },
            { word: "vsichni.", start: 0.9, end: 1.6, confidence: 0.7 },
            { word: "Vitejte", start: 6.2, end: 6.8, confidence: 0.7 },
            { word: "na", start: 6.8, end: 7.0, confidence: 0.7 },
            { word: "besede.", start: 7.0, end: 12.4, confidence: 0.7 },
          ],
          confidence: 0.7,
        },
      ],
    },
    null,
    2
  )
);

const configPath = path.join(root, "besedy.toml");
fs.writeFileSync(
  configPath,
  `[paths]\ntext_data_dir = "${dataDir}"\ntranscripts_dir = "transcripts"\ncorrections_dir = "${correctionsDir}"\n`
);
process.env.BESEDY_CONFIG = configPath;
process.env.BESEDY_BASE_DIR = dataDir;

const failures: string[] = [];
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}`, detail ?? "");
  }
}

async function main() {
  const prisma = (await import("@/lib/db")).default;
  const { startWorkspace, listSpans, computeProgress, archiveWorkspace, findResumePosition } =
    await import("@/lib/correction/workspace-service");
  const { saveAndApprove, recordDecision, listSpanHistory } = await import("@/lib/correction/decision-service");
  const { acceptContributorTerms } = await import("@/lib/correction/consent");
  // A full listen at normal speed, which every approve and disapprove reports (ADR 0012).
  const HEARD = { heardFraction: 1, minPlaybackRate: 1, maxPlaybackRate: 1 };
  const { recordFlag } = await import("@/lib/correction/flag-service");
  const { SEGMENTATION_PARAMS, SEGMENTATION_VERSION } = await import("@/lib/correction/segmentation");
  const { appendGuideRevision } = await import("@/lib/correction/guide");
  const { getPublicationEligibility } = await import("@/lib/correction/publication-eligibility");
  const {
    publishTranscript,
    unpublishTranscript,
    reconcilePublication,
    rollbackPublication,
    completeIndexSync,
  } = await import("@/lib/correction/publication-service");
  const { resolveReaderTranscriptSource, resolveSearchTranscriptSource, resolveOriginalTranscriptSource } =
    await import("@/lib/correction/resolve");
  const { readIndexPointer, resolvePublicationFilePath, writeIndexPointer } = await import("@/lib/correction/storage");

  // Publication waits for the search index, which the host worker builds. The
  // smoke check stands in for that worker: it records what the publication
  // service asked for and reports completion by hand, so the state machine is
  // exercised without Prefect. Paths are reported the way the worker sees
  // them, under its own mount, because that is what the web side must accept.
  const indexSyncRequests: Array<{ operation: string; operationToken: string; attempt: number }> = [];
  let failNextIndexSyncSubmit = false;
  const deps = {
    indexSync: async (request: { operation: string; operationToken: string; attempt: number }) => {
      if (failNextIndexSyncSubmit) {
        failNextIndexSyncSubmit = false;
        throw new Error("jobs API unreachable");
      }
      indexSyncRequests.push({
        operation: request.operation,
        operationToken: request.operationToken,
        attempt: request.attempt,
      });
      return { jobId: randomUUID() };
    },
  };
  const hostCorrectionsRoot = "/host/besedy_corrections";
  const indexedPathFor = (workspaceId: string, publicationId: string) =>
    `${hostCorrectionsRoot}/corrections_${CATALOG_ID}/${workspaceId}/publications/${publicationId}/transcript.json`;
  const machineIndexedPath = `/host/besedy_data/transcripts/transcripts_${CATALOG_ID}/${BACKEND}/${AUDIO_HASH}/transcript.json`;
  const publicationStatus = async (publicationId: string) =>
    (
      await prisma.transcriptPublication.findUniqueOrThrow({
        where: { id: publicationId },
        select: { status: true },
      })
    ).status;

  // --- fixture -------------------------------------------------------------
  const alice = await prisma.user.create({
    data: {
      id: `alice-${randomUUID()}`,
      email: `alice-${randomUUID()}@example.test`,
      status: "ACTIVE",
    },
  });
  const bob = await prisma.user.create({
    data: {
      id: `bob-${randomUUID()}`,
      email: `bob-${randomUUID()}@example.test`,
      status: "ACTIVE",
    },
  });
  await prisma.workflowGroup.create({
    data: {
      id: CATALOG_ID,
      archivedCatalogPath: "/tmp/archived.csv",
      metadataCatalogPath: "/tmp/metadata.csv",
    },
  });
  await prisma.catalogEntry.create({
    data: {
      workflowGroupId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      hasArchived: true,
      hasMetadata: true,
      isActionable: true,
      isPublished: true,
    },
  });
  const location = await prisma.location.create({
    data: { workflowGroupId: CATALOG_ID, name: "Test place" },
  });
  const event = await prisma.catalogEvent.create({
    data: {
      workflowGroupId: CATALOG_ID,
      locationId: location.id,
      dateYear: 2026,
      createdById: alice.id,
      updatedById: alice.id,
    },
  });
  await prisma.catalogEventRecording.create({
    data: {
      eventId: event.id,
      workflowGroupId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      isPrimary: true,
    },
  });

  // --- before correction ---------------------------------------------------
  console.log("\nbefore correction starts");
  check(
    "reader withholds an eligible primary transcript",
    (await resolveReaderTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "withheld"
  );
  check(
    "search keeps the machine transcript",
    (await resolveSearchTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "machine"
  );
  check(
    "privileged original is the configured machine transcript",
    (await resolveOriginalTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "machine"
  );

  // --- start ---------------------------------------------------------------
  console.log("\nstarting correction");
  const startCode = async (userId: string) => {
    try {
      await startWorkspace({
        catalogId: CATALOG_ID,
        audioHash: AUDIO_HASH,
        transcriptsPath: path.join(transcriptsDir, `transcripts_${CATALOG_ID}`),
        userId,
      });
      return "started";
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  };
  check("refuses to start without contributor consent", (await startCode(alice.id)) === "CONSENT_REQUIRED");
  await acceptContributorTerms(alice.id);
  check("refuses to start without a saved guide", (await startCode(alice.id)) === "GUIDE_MISSING");
  const guide = await appendGuideRevision(CATALOG_ID, "# Návod\n\nPište, co zaznělo.", alice.id);
  await acceptContributorTerms(bob.id);

  const workspace = await startWorkspace({
    catalogId: CATALOG_ID,
    audioHash: AUDIO_HASH,
    transcriptsPath: path.join(transcriptsDir, `transcripts_${CATALOG_ID}`),
    userId: alice.id,
  });
  check("freezes the configured default backend", workspace.sourceBackend === BACKEND, workspace.sourceBackend);
  check("cuts the decoded chunk into spans at the 1 s pause", workspace.spanCount === 2, workspace.spanCount);
  check("records the span duration", workspace.spanDurationSeconds === 12, workspace.spanDurationSeconds);
  {
    const stored = await prisma.transcriptWorkspace.findUniqueOrThrow({ where: { id: workspace.id } });
    const audioBytes = fs.readFileSync(path.join(stagedAudioDir, `${AUDIO_HASH}.wav`));
    check(
      "records the segmentation and the staged audio",
      stored.segmentationVersion === "chunks-v1" &&
        stored.sourceChunkCount === 1 &&
        stored.stagedAudioSha256 === createHash("sha256").update(audioBytes).digest("hex") &&
        Number(stored.stagedAudioSize) === audioBytes.length,
      stored
    );
    const rows = await prisma.transcriptSpan.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { ordinal: "asc" },
      include: { currentRevision: true },
    });
    check(
      "spans carry their chunk, regions, words and the machine text",
      rows.length === 2 &&
        rows.every((row) => row.chunkOrdinal === 0) &&
        rows[0].firstRegionIndex === 0 &&
        rows[1].firstRegionIndex === 1 &&
        rows[0].endSample === seconds(5) &&
        rows[1].startSample === seconds(6) &&
        JSON.stringify(rows[1].speechRegions) === JSON.stringify([[seconds(6), seconds(13)]]) &&
        (rows[0].machineWords as unknown[]).length === 3 &&
        rows[0].originalText === "Dobry den vsichni." &&
        rows[1].originalText === "Vitejte na besede.",
      rows.map((row) => [row.firstRegionIndex, row.startSample, row.endSample, row.originalText])
    );
    check(
      "imported revisions are machine text under the saved guide",
      rows.every(
        (row) => row.currentRevision?.origin === "MACHINE" && row.currentRevision.guideRevisionId === guide.revisionId
      )
    );
    const manifest = JSON.parse(
      fs.readFileSync(path.join(correctionsDir, `corrections_${CATALOG_ID}`, workspace.id, "workspace.json"), "utf-8")
    );
    check(
      "writes the workspace manifest the Python guards read",
      manifest.status === "active" && manifest.staged_audio.sha256 === stored.stagedAudioSha256,
      manifest
    );
  }

  let startedTwice = false;
  try {
    await startWorkspace({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      transcriptsPath: path.join(transcriptsDir, `transcripts_${CATALOG_ID}`),
      userId: bob.id,
    });
    startedTwice = true;
  } catch {
    // expected
  }
  check("refuses a second live workspace", !startedTwice);

  check(
    "privileged original becomes the frozen source",
    (await resolveOriginalTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "frozen"
  );

  // --- correcting ----------------------------------------------------------
  console.log("\ncorrecting");
  const page = await listSpans(workspace.id);
  const [first] = page.spans;
  check("spans start not reviewed", first.state === "not_reviewed", first.state);

  const edited = await saveAndApprove({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: first.id,
    userId: alice.id,
    expectedRevisionId: first.revisionId,
    text: "Dobrý den všichni.",
  });
  check("an edit plus its approval needs a second person", edited.state === "needs_second_approval", edited.state);
  check("the edit created a new revision", edited.revisionId !== first.revisionId);
  {
    const revision = await prisma.transcriptSpanRevision.findUniqueOrThrow({ where: { id: edited.revisionId } });
    check(
      "an edit is a manual revision under the active guide",
      revision.origin === "MANUAL" && revision.guideRevisionId === guide.revisionId,
      revision
    );
    const decision = await prisma.transcriptSpanDecision.findFirstOrThrow({
      where: { revisionId: edited.revisionId, actorKey: alice.id },
    });
    check(
      "the approval records what was heard",
      decision.heardFraction === 1 && decision.minPlaybackRate === 1 && decision.maxPlaybackRate === 1,
      decision
    );
  }
  {
    let code: string | undefined;
    try {
      await recordDecision({
        workspaceId: workspace.id,
        spanId: first.id,
        userId: bob.id,
        expectedRevisionId: edited.revisionId,
        kind: "APPROVE",
      });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    check("an approval without a playback report is refused", code === "PLAYBACK_REQUIRED", code);
  }

  // --- flags ----------------------------------------------------------------
  console.log("\nflags on the audio");
  {
    const flagged = await recordFlag({
      workspaceId: workspace.id,
      spanId: first.id,
      userId: alice.id,
      kind: "OTHER_LANGUAGE",
      action: "SET",
      languageCode: "en",
      idempotencyKey: "flag-1",
    });
    check(
      "a flag is set with its language",
      flagged.flags.length === 1 && flagged.flags[0].kind === "OTHER_LANGUAGE" && flagged.flags[0].languageCode === "en",
      flagged
    );
    const replayed = await recordFlag({
      workspaceId: workspace.id,
      spanId: first.id,
      userId: alice.id,
      kind: "OTHER_LANGUAGE",
      action: "SET",
      languageCode: "en",
      idempotencyKey: "flag-1",
    });
    check(
      "a retried flag replays",
      flagged.changed && !flagged.replayed && replayed.replayed && !replayed.changed && replayed.flags.length === 1,
      { flagged, replayed }
    );
    let commentConflict: string | undefined;
    try {
      await recordFlag({
        workspaceId: workspace.id,
        spanId: first.id,
        userId: alice.id,
        kind: "OTHER_LANGUAGE",
        action: "SET",
        languageCode: "en",
        comment: "mostly English",
        idempotencyKey: "flag-1",
      });
    } catch (error) {
      commentConflict = (error as { code?: string }).code;
    }
    check("the same key with another comment is refused", commentConflict === "IDEMPOTENCY_CONFLICT", commentConflict);
    await recordFlag({ workspaceId: workspace.id, spanId: first.id, userId: bob.id, kind: "UNCLEAR", action: "SET" });
    const repeated = await recordFlag({
      workspaceId: workspace.id,
      spanId: first.id,
      userId: bob.id,
      kind: "UNCLEAR",
      action: "SET",
    });
    check(
      "setting a flag twice records one event",
      !repeated.changed &&
        !repeated.replayed &&
        (await prisma.transcriptSpanFlagEvent.count({ where: { spanId: first.id, kind: "UNCLEAR" } })) === 1,
      repeated
    );
    const view = (await listSpans(workspace.id)).spans.find((span) => span.id === first.id);
    check(
      "the span view carries its flags and speech regions",
      view?.flags.map((flag) => flag.kind).sort().join(",") === "OTHER_LANGUAGE,UNCLEAR" &&
        JSON.stringify(view?.speechRegions) === JSON.stringify([[0, seconds(5)]]),
      view
    );
    await recordFlag({ workspaceId: workspace.id, spanId: first.id, userId: alice.id, kind: "UNCLEAR", action: "CLEAR" });
    await recordFlag({ workspaceId: workspace.id, spanId: first.id, userId: alice.id, kind: "OTHER_LANGUAGE", action: "CLEAR" });
    const cleared = (await listSpans(workspace.id)).spans.find((span) => span.id === first.id);
    check("cleared flags are gone, and their history stays", cleared?.flags.length === 0 &&
      (await prisma.transcriptSpanFlagEvent.count({ where: { spanId: first.id } })) === 4);
    let flagCode: string | undefined;
    try {
      await recordFlag({ workspaceId: workspace.id, spanId: first.id, userId: alice.id, kind: "OTHER_LANGUAGE", action: "SET" });
    } catch (error) {
      flagCode = (error as { code?: string }).code;
    }
    check("another language needs its code", flagCode === "INVALID_FLAG", flagCode);
    const clearRequest = {
      workspaceId: workspace.id,
      spanId: first.id,
      userId: alice.id,
      kind: "OTHER_LANGUAGE" as const,
      action: "CLEAR" as const,
      languageCode: "en",
      idempotencyKey: "clear-1",
    };
    await recordFlag({ ...clearRequest, action: "SET" as const, idempotencyKey: "set-again" });
    await recordFlag(clearRequest);
    const retriedClear = await recordFlag(clearRequest);
    check("a retried clear that repeats the language code replays", retriedClear.replayed, retriedClear);
    check(
      "flags do not change the span's state",
      cleared?.state === "needs_second_approval",
      cleared?.state
    );
  }

  let staleRejected = false;
  try {
    await saveAndApprove({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: first.id,
      userId: bob.id,
      expectedRevisionId: first.revisionId,
      text: "something else",
    });
  } catch (error) {
    staleRejected = (error as { code?: string }).code === "REVISION_CONFLICT";
  }
  check("a stale revision is rejected", staleRejected);
  {
    let code: string | undefined;
    try {
      await recordDecision({
        workspaceId: workspace.id,
        spanId: first.id,
        userId: bob.id,
        expectedRevisionId: first.revisionId,
        kind: "APPROVE",
      });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    check("a stale request without playback is a revision conflict first", code === "REVISION_CONFLICT", code);
  }

  const key = randomUUID();
  const firstCall = await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: first.id,
    userId: bob.id,
    expectedRevisionId: edited.revisionId,
    kind: "APPROVE",
    idempotencyKey: key,
  });
  const replay = await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: first.id,
    userId: bob.id,
    expectedRevisionId: edited.revisionId,
    kind: "APPROVE",
    idempotencyKey: key,
  });
  check("two distinct approvals finish a span", firstCall.state === "done", firstCall.state);
  check("a replayed idempotency key changes nothing", replay.replayed && replay.approverIds.length === 2);

  let reusedKeyRefused: string | null = null;
  try {
    await recordDecision({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: first.id,
      userId: bob.id,
      expectedRevisionId: edited.revisionId,
      kind: "DISAPPROVE",
      idempotencyKey: key,
    });
  } catch (error) {
    reusedKeyRefused = (error as { code?: string }).code ?? null;
  }
  check(
    "the same key cannot be reused for a different action",
    reusedKeyRefused === "IDEMPOTENCY_CONFLICT",
    reusedKeyRefused
  );

  // An edit and a bare approval both record APPROVE, so the decision kind
  // cannot tell them apart; the command identity has to.
  const editKey = randomUUID();
  const editSpan = (await listSpans(workspace.id)).spans[1];
  await saveAndApprove({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: editSpan.id,
    userId: alice.id,
    expectedRevisionId: editSpan.revisionId,
    text: "first wording",
    idempotencyKey: editKey,
  });

  let secondEditRefused: string | null = null;
  try {
    const current = (await listSpans(workspace.id)).spans[1];
    await saveAndApprove({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: current.id,
      userId: alice.id,
      expectedRevisionId: current.revisionId,
      text: "different wording",
      idempotencyKey: editKey,
    });
  } catch (error) {
    secondEditRefused = (error as { code?: string }).code ?? null;
  }
  check(
    "a different edit under the same key is refused, not silently dropped",
    secondEditRefused === "IDEMPOTENCY_CONFLICT",
    secondEditRefused
  );
  check(
    "the first wording is still the current text",
    (await listSpans(workspace.id)).spans[1].text === "first wording",
    (await listSpans(workspace.id)).spans[1].text
  );

  // Two identical requests arriving together must both succeed, one of them by
  // replaying the other, rather than the loser hitting the unique constraint.
  const concurrentKey = randomUUID();
  const concurrentSpan = (await listSpans(workspace.id)).spans[0];
  const concurrent = await Promise.allSettled([
    recordDecision({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: concurrentSpan.id,
      userId: alice.id,
      expectedRevisionId: concurrentSpan.revisionId,
      kind: "APPROVE",
      idempotencyKey: concurrentKey,
    }),
    recordDecision({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: concurrentSpan.id,
      userId: alice.id,
      expectedRevisionId: concurrentSpan.revisionId,
      kind: "APPROVE",
      idempotencyKey: concurrentKey,
    }),
  ]);
  check(
    "simultaneous identical requests both succeed, one as a replay",
    concurrent.every((outcome) => outcome.status === "fulfilled") &&
      concurrent.some((outcome) => outcome.status === "fulfilled" && outcome.value.replayed),
    concurrent.map((o) =>
      o.status === "fulfilled" ? `ok replayed=${o.value.replayed}` : `rejected ${(o.reason as { code?: string }).code}`
    )
  );

  // The same action on a later revision is a different command.
  const staleKey = randomUUID();
  const revisionSpan = (await listSpans(workspace.id)).spans[1];
  await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: revisionSpan.id,
    userId: bob.id,
    expectedRevisionId: revisionSpan.revisionId,
    kind: "APPROVE",
    idempotencyKey: staleKey,
  });
  await saveAndApprove({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: revisionSpan.id,
    userId: alice.id,
    expectedRevisionId: revisionSpan.revisionId,
    text: "moved on",
  });
  let staleRevisionRefused: string | null = null;
  try {
    const moved = (await listSpans(workspace.id)).spans[1];
    await recordDecision({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: moved.id,
      userId: bob.id,
      expectedRevisionId: moved.revisionId,
      kind: "APPROVE",
      idempotencyKey: staleKey,
    });
  } catch (error) {
    staleRevisionRefused = (error as { code?: string }).code ?? null;
  }
  check(
    "the same key on a later revision is refused, not replayed",
    staleRevisionRefused === "IDEMPOTENCY_CONFLICT",
    staleRevisionRefused
  );

  // The idempotency checks above edited this span, so work from its current
  // revision rather than the one captured when the page was first listed.
  const secondNow = (await listSpans(workspace.id)).spans[1];
  await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: secondNow.id,
    userId: bob.id,
    expectedRevisionId: secondNow.revisionId,
    kind: "APPROVE",
  });
  await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: secondNow.id,
    userId: alice.id,
    expectedRevisionId: secondNow.revisionId,
    kind: "DISAPPROVE",
  });
  const blocked = await getPublicationEligibility(workspace.id);
  check("an objection made after the approvals blocks publication", !blocked.eligible, blocked);

  let refusedWhileBlocked = false;
  try {
    await publishTranscript({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      userId: alice.id,
    }, deps);
  } catch (error) {
    refusedWhileBlocked = (error as { code?: string }).code === "NOT_ELIGIBLE_FOR_PUBLICATION";
  }
  check("publication refuses a disputed transcript", refusedWhileBlocked);

  await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: secondNow.id,
    userId: alice.id,
    expectedRevisionId: secondNow.revisionId,
    kind: "WITHDRAW",
  });
  await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: secondNow.id,
    userId: alice.id,
    expectedRevisionId: secondNow.revisionId,
    kind: "APPROVE",
  });
  const eligibility = await getPublicationEligibility(workspace.id);
  check("withdrawing an objection unblocks it", eligibility.eligible, eligibility);

  const progress = await computeProgress(workspace.id);
  check("progress is measured in audio", progress.fullyApprovedDurationSeconds === 12, progress);

  console.log("\ntraining export during concurrent correction");
  {
    const { buildTrainingExport } = await import("@/lib/correction/training-export");
    const span = (await listSpans(workspace.id)).spans[0];
    const flag = (action: "SET" | "CLEAR") => recordFlag({
      workspaceId: workspace.id, spanId: span.id, userId: alice.id, kind: "UNCLEAR", action,
    });
    const decide = (kind: "APPROVE" | "DISAPPROVE") => recordDecision({
      workspaceId: workspace.id, spanId: span.id, userId: bob.id,
      expectedRevisionId: span.revisionId, kind, playback: HEARD,
    });
    const exportChunk = async () => (await buildTrainingExport(CATALOG_ID, undefined, { audioHash: AUDIO_HASH }))
      .workspaces[0].chunks[0];
    check("fully heard approvals qualify a chunk for training", (await exportChunk()).eligible);
    await flag("SET");

    // Pause the export just before its flag read, then commit a disapproval
    // followed by clearing the flag on separate writer transactions. The
    // chunk is never eligible: it is flagged first, and disputed afterwards.
    // READ COMMITTED would combine the old approvals with the cleared flag.
    const originalTransaction = prisma.$transaction;
    const transaction = originalTransaction.bind(prisma);
    let interleaved = false;
    prisma.$transaction = (async (
      read: (tx: Prisma.TransactionClient) => Promise<unknown>,
      options?: Parameters<typeof prisma.$transaction>[1]
    ) => transaction(async (tx) => {
      const raw = tx.$queryRaw.bind(tx);
      const readRaw = async <T>(statement: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
        const sql = "strings" in statement ? statement.strings.join("") : statement.join("");
        if (!interleaved && sql.includes("FROM transcript_span_flag_event")) {
          interleaved = true;
          await decide("DISAPPROVE");
          await flag("CLEAR");
        }
        return raw<T>(statement, ...values);
      };
      // Use a proxy: assigning a method on Prisma's transaction proxy can
      // also replace it on the root client used by the concurrent writers.
      return read(new Proxy(tx, {
        get(target, property, receiver) {
          return property === "$queryRaw" ? readRaw : Reflect.get(target, property, receiver);
        },
      }));
    }, options)) as typeof prisma.$transaction;
    try {
      const exported = await exportChunk();
      check("a concurrent writer committed between export reads", interleaved);
      check(
        "the export keeps the flag from its approval snapshot",
        !exported.eligible && exported.reasons.some((reason) => reason.includes("flagged UNCLEAR")),
        exported
      );
    } finally {
      prisma.$transaction = originalTransaction;
    }
    check("a subsequent export sees the disapproval", (await exportChunk()).reasons.some((reason) => reason.includes("needs_attention")));
    await decide("APPROVE");
  }

  // --- the publication lock ------------------------------------------------
  // A disapproval racing a publish must not end with both succeeding: that is
  // a disputed span inside a published snapshot. Either order is acceptable.
  console.log("\nracing a decision against a publication");
  const racedSpan = (await listSpans(workspace.id)).spans[0];
  const [publishOutcome, decisionOutcome] = await Promise.allSettled([
    publishTranscript({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      userId: alice.id,
    }, deps),
    recordDecision({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: racedSpan.id,
      userId: bob.id,
      expectedRevisionId: racedSpan.revisionId,
      kind: "DISAPPROVE",
    }),
  ]);

  const publishWon = publishOutcome.status === "fulfilled";
  const decisionWon = decisionOutcome.status === "fulfilled";
  const disputedInSnapshot =
    publishWon &&
    decisionWon &&
    (await prisma.transcriptPublicationSpan.count({
      where: {
        publicationId: publishOutcome.value.publicationId,
        revisionId: racedSpan.revisionId,
      },
    })) > 0;
  check("a disputed span is never inside a published snapshot", !disputedInSnapshot, {
    publishWon,
    decisionWon,
  });

  if (publishWon) {
    // The publication that won is waiting for the search index; confirm it so
    // the workspace unlocks for the rest of the run.
    await completeIndexSync(
      {
        catalogId: CATALOG_ID,
        audioHash: AUDIO_HASH,
        operation: "publish",
        operationToken: publishOutcome.value.publicationId,
        status: "SUCCEEDED",
        transcriptFingerprint: "e".repeat(64),
        transcriptPath: indexedPathFor(workspace.id, publishOutcome.value.publicationId),
      },
      deps
    );
    // Return to a machine source so the rollback checks below always exercise
    // a machine transcript that belongs to the active search backend.
    await unpublishTranscript({ catalogId: CATALOG_ID, audioHash: AUDIO_HASH }, deps);
    const withdrawal = await prisma.transcriptWorkspace.findUniqueOrThrow({
      where: { id: workspace.id },
      select: { searchWithdrawalId: true },
    });
    await completeIndexSync(
      {
        catalogId: CATALOG_ID,
        audioHash: AUDIO_HASH,
        operation: "withdraw",
        operationToken: withdrawal.searchWithdrawalId!,
        status: "SUCCEEDED",
        transcriptFingerprint: "m".repeat(64),
        transcriptPath: machineIndexedPath,
      },
      deps
    );
  }

  // Put the span back into an approved state for the rest of the run.
  if (decisionWon) {
    const current = (await listSpans(workspace.id)).spans[0];
    await recordDecision({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: current.id,
      userId: bob.id,
      expectedRevisionId: current.revisionId,
      kind: "WITHDRAW",
    });
    await recordDecision({
    playback: HEARD,
      workspaceId: workspace.id,
      spanId: current.id,
      userId: bob.id,
      expectedRevisionId: current.revisionId,
      kind: "APPROVE",
    });
  }

  // --- resuming and attribution --------------------------------------------
  console.log("\nresuming, and naming who acted");
  const resumeForBob = await findResumePosition(workspace.id, bob.id);
  check(
    "resume skips what this person already approved",
    resumeForBob === null || resumeForBob.ordinal > 0,
    resumeForBob
  );

  const historySpan = (await listSpans(workspace.id)).spans[0];
  const history = await listSpanHistory(workspace.id, historySpan.id);
  check(
    "history names the people in it",
    history.some((entry) => entry.actorName !== null),
    history.map((entry) => entry.actorName)
  );

  // --- publishing ----------------------------------------------------------
  console.log("\npublishing");

  // Change the text once more, so the publication below is a new snapshot
  // whichever side won the race above, and re-approve it.
  const refreshSpan = (await listSpans(workspace.id)).spans[1];
  const refreshed = await saveAndApprove({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: refreshSpan.id,
    userId: alice.id,
    expectedRevisionId: refreshSpan.revisionId,
    text: "Vítejte na dnešní besedě.",
  });
  await recordDecision({
    playback: HEARD,
    workspaceId: workspace.id,
    spanId: refreshSpan.id,
    userId: bob.id,
    expectedRevisionId: refreshed.revisionId,
    kind: "APPROVE",
  });

  // The jobs API being down must not lose rendered work: the publication
  // records why it stalled, and publishing again picks it up rather than
  // making a second one.
  failNextIndexSyncSubmit = true;
  const stalled = await publishTranscript(
    { catalogId: CATALOG_ID, audioHash: AUDIO_HASH, userId: alice.id },
    deps
  );
  check(
    "a failed job submission is reported on the publication",
    stalled.status === "ACTIVATING" && stalled.error?.code === "INDEX_SYNC_SUBMIT_FAILED",
    stalled
  );
  const resumed = await publishTranscript(
    { catalogId: CATALOG_ID, audioHash: AUDIO_HASH, userId: alice.id },
    deps
  );
  check(
    "publishing again resumes the stalled publication and clears the error",
    resumed.resumed && resumed.publicationId === stalled.publicationId && resumed.error === null,
    resumed
  );
  // Roll it back so the ordinary path below starts clean; it is activating,
  // so the search side has to confirm before it is gone.
  await rollbackPublication(stalled.publicationId, workspace.id, deps);
  const missingMachineRollback = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "rollback",
      operationToken: stalled.publicationId,
      status: "SUCCEEDED",
      transcriptFingerprint: null,
      transcriptPath: null,
    },
    deps
  );
  check(
    "rollback waits when the in-scope machine transcript is missing from search",
    missingMachineRollback.outcome === "source_mismatch" &&
      (await publicationStatus(stalled.publicationId)) === "ROLLING_BACK",
    missingMachineRollback
  );
  await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "rollback",
      operationToken: stalled.publicationId,
      status: "SUCCEEDED",
      transcriptFingerprint: "b".repeat(64),
      transcriptPath: machineIndexedPath,
    },
    deps
  );
  check(
    "the stalled publication is rolled back once search confirms",
    (await publicationStatus(stalled.publicationId)) === "ROLLED_BACK"
  );

  // A pending publication has told the index nothing, so rolling it back
  // needs no job. Reproduce the crash between the manifest and the render.
  const pendingId = randomUUID();
  await prisma.transcriptPublication.create({
    data: {
      id: pendingId,
      workspaceId: workspace.id,
      workflowGroupId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      status: "PENDING",
      requiredApprovals: 2,
      publishedById: alice.id,
      spanCount: 2,
      durationSeconds: 12,
      previousSourceKind: "machine",
      previousSourceRef: BACKEND,
    },
  });
  const requestsBeforePendingRollback = indexSyncRequests.length;
  const pendingRollback = await rollbackPublication(pendingId, workspace.id, deps);
  check(
    "rolling back a pending publication finishes at once without a job",
    pendingRollback === "ROLLED_BACK" &&
      (await publicationStatus(pendingId)) === "ROLLED_BACK" &&
      indexSyncRequests.length === requestsBeforePendingRollback,
    pendingRollback
  );

  const published = await publishTranscript(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      userId: alice.id,
    },
    deps
  );
  check("publication waits for the search index", published.status === "ACTIVATING", published);
  check(
    "the index sync was requested for this publication",
    indexSyncRequests.some(
      (request) => request.operation === "publish" && request.operationToken === published.publicationId
    ),
    indexSyncRequests
  );
  check(
    "the pointer is published as activating before the database moves",
    (await readIndexPointer(CATALOG_ID, AUDIO_HASH))?.state === "activating"
  );
  const readerWhileActivating = await resolveReaderTranscriptSource(CATALOG_ID, AUDIO_HASH);
  check(
    "the reader is unchanged while the index catches up",
    readerWhileActivating.kind !== "publication" ||
      readerWhileActivating.publicationId !== published.publicationId,
    readerWhileActivating
  );

  const mismatch = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "publish",
      operationToken: published.publicationId,
      status: "SUCCEEDED",
      transcriptFingerprint: "1".repeat(64),
      transcriptPath: indexedPathFor(workspace.id, randomUUID()),
    },
    deps
  );
  check(
    "a report naming a different source does not publish",
    mismatch.outcome === "source_mismatch" && (await publicationStatus(published.publicationId)) === "ACTIVATING",
    mismatch
  );

  const failedSync = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "publish",
      operationToken: published.publicationId,
      status: "FAILED",
      errorCode: "rag_colbert_index_failed",
      errorMessage: "the worker fell over",
    },
    deps
  );
  const afterFailure = await prisma.transcriptPublication.findUniqueOrThrow({
    where: { id: published.publicationId },
    select: { status: true, errorCode: true },
  });
  check(
    "a failed sync is recorded and the publication keeps waiting",
    failedSync.outcome === "failure_recorded" &&
      afterFailure.status === "ACTIVATING" &&
      afterFailure.errorCode === "rag_colbert_index_failed",
    afterFailure
  );

  const resubmitted = await reconcilePublication(published.publicationId, workspace.id, deps);
  check(
    "reconciling without a report asks the worker again",
    resubmitted === "ACTIVATING" &&
      indexSyncRequests.filter((request) => request.operationToken === published.publicationId).length >= 2,
    indexSyncRequests
  );

  const completed = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "publish",
      operationToken: published.publicationId,
      status: "SUCCEEDED",
      transcriptFingerprint: "f".repeat(64),
      transcriptPath: indexedPathFor(workspace.id, published.publicationId),
    },
    deps
  );
  const publishedRow = await prisma.transcriptPublication.findUniqueOrThrow({
    where: { id: published.publicationId },
    select: { status: true, searchSourceFingerprint: true, errorCode: true },
  });
  check(
    "the publication succeeds once search confirms the text",
    completed.outcome === "published" && publishedRow.status === "SUCCEEDED",
    { completed, publishedRow }
  );
  check(
    "the publication records what search indexed",
    publishedRow.searchSourceFingerprint === "f".repeat(64) && publishedRow.errorCode === null,
    publishedRow
  );
  check(
    "a late duplicate report is ignored",
    (
      await completeIndexSync(
        {
          catalogId: CATALOG_ID,
          audioHash: AUDIO_HASH,
          operation: "publish",
          operationToken: published.publicationId,
          status: "SUCCEEDED",
          transcriptFingerprint: "f".repeat(64),
          transcriptPath: indexedPathFor(workspace.id, published.publicationId),
        },
        deps
      )
    ).outcome === "already_final"
  );

  for (const format of ["json", "txt", "srt", "vtt"] as const) {
    const artifact = resolvePublicationFilePath(CATALOG_ID, workspace.id, published.publicationId, format);
    check(`renders transcript.${format}`, fs.existsSync(artifact), artifact);
  }

  const document = JSON.parse(
    fs.readFileSync(resolvePublicationFilePath(CATALOG_ID, workspace.id, published.publicationId, "json"), "utf-8")
  );
  check(
    "published JSON carries the corrected text",
    document.meta.transcript_text.includes("Dobrý den"),
    document.meta.transcript_text
  );
  check("published JSON keeps the honest backend", document.meta.backend === "faster-whisper");
  check("published JSON omits num_words", !("num_words" in document.meta));
  check(
    "published segments are text-only",
    document.segments.every(
      (s: { words: unknown[]; confidence: null }) => s.words.length === 0 && s.confidence === null
    )
  );
  check("published JSON records provenance", document.meta.correction.required_approvals === 2);

  const pointer = await readIndexPointer(CATALOG_ID, AUDIO_HASH);
  check("an index pointer is published for the search side", pointer?.state === "active", pointer);
  check(
    "the pointer carries the artifact's real hash, which the indexer verifies",
    pointer !== null &&
      createHash("sha256")
        .update(
          fs.readFileSync(
            resolvePublicationFilePath(CATALOG_ID, workspace.id, published.publicationId, "json"),
            "utf-8"
          )
        )
        .digest("hex") === pointer.artifact_sha256
  );

  check(
    "the reader now resolves the publication",
    (await resolveReaderTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "publication"
  );
  check(
    "search now resolves the publication",
    (await resolveSearchTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "publication"
  );

  // --- recovery is scoped to the workspace it was asked about --------------
  // Against a second real workspace, not a made-up id: a missing workspace is
  // refused by the lock before ownership is ever considered, which would test
  // the wrong guard.
  const otherHash = createHash("sha256").update(randomUUID()).digest("hex");
  const otherDir = path.join(transcriptsDir, `transcripts_${CATALOG_ID}`, BACKEND_WORKFLOW, BACKEND_MODEL, otherHash);
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(
    path.join(otherDir, "transcript.json"),
    JSON.stringify({
      meta: {
        backend: "faster-whisper",
        model: "large-v3",
        audio_filepath: writeStagedAudio(otherHash, 4),
        duration: 4,
        generation_params: {
          transcription_options: { clip_timestamps: [{ start: seconds(0), end: seconds(4) }] },
        },
      },
      segments: [{ start: 0, end: 4, text: "Jina nahravka.", confidence: null, words: [] }],
    })
  );
  await prisma.catalogEntry.create({
    data: {
      workflowGroupId: CATALOG_ID,
      audioHash: otherHash,
      hasArchived: true,
      hasMetadata: true,
      isActionable: true,
      isPublished: true,
    },
  });
  const otherEvent = await prisma.catalogEvent.create({
    data: {
      workflowGroupId: CATALOG_ID,
      locationId: location.id,
      dateYear: 2026,
      sessionIndex: 2,
      createdById: alice.id,
      updatedById: alice.id,
    },
  });
  await prisma.catalogEventRecording.create({
    data: {
      eventId: otherEvent.id,
      workflowGroupId: CATALOG_ID,
      audioHash: otherHash,
      isPrimary: true,
    },
  });
  const otherWorkspace = await startWorkspace({
    catalogId: CATALOG_ID,
    audioHash: otherHash,
    transcriptsPath: path.join(transcriptsDir, `transcripts_${CATALOG_ID}`),
    userId: alice.id,
  });
  const foreignWorkspaceId = otherWorkspace.id;
  let reconcileRefused = false;
  try {
    await reconcilePublication(published.publicationId, foreignWorkspaceId);
  } catch (error) {
    reconcileRefused = (error as { code?: string }).code === "PUBLICATION_NOT_FOUND";
  }
  check("reconciling refuses a publication from another workspace", reconcileRefused);

  let rollbackRefused = false;
  try {
    await rollbackPublication(published.publicationId, foreignWorkspaceId, deps);
  } catch (error) {
    rollbackRefused = (error as { code?: string }).code === "PUBLICATION_NOT_FOUND";
  }
  check("rolling back refuses a publication from another workspace", rollbackRefused);

  // Reproduce a crash just after rollback intent committed: web resolution
  // has returned to the previous source while the index pointer is still on
  // the newer one. Resuming restores the pointer, and any later replay is a
  // true no-op.
  const pointerBefore = await readIndexPointer(CATALOG_ID, AUDIO_HASH);
  const previousSource = await prisma.transcriptPublication.findUniqueOrThrow({
    where: { id: published.publicationId },
    select: { previousSourceKind: true, previousSourceRef: true },
  });
  // What search should hold once this publication is rolled back: the
  // publication before it if the race above published one, else machine text.
  const previousPublicationId =
    previousSource.previousSourceKind === "publication" ? previousSource.previousSourceRef : null;
  const restoredPath = previousPublicationId
    ? indexedPathFor(workspace.id, previousPublicationId)
    : machineIndexedPath;
  const pointerIsRestored = (pointer: Awaited<ReturnType<typeof readIndexPointer>>) =>
    previousPublicationId ? pointer?.publication_id === previousPublicationId : pointer === null;

  await prisma.transcriptWorkspace.update({
    where: { id: workspace.id },
    data: { readerPublicationId: null, searchPublicationId: null },
  });
  await prisma.transcriptPublication.update({
    where: { id: published.publicationId },
    data: { status: "ROLLING_BACK" },
  });
  check(
    "an interrupted rollback leaves search ahead of web resolution",
    pointerBefore !== null &&
      (await resolveSearchTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "machine"
  );

  await rollbackPublication(published.publicationId, workspace.id, deps);
  check(
    "resuming rollback restores the previous pointer and waits for search",
    pointerIsRestored(await readIndexPointer(CATALOG_ID, AUDIO_HASH)) &&
      (await publicationStatus(published.publicationId)) === "ROLLING_BACK" &&
      indexSyncRequests.some(
        (request) => request.operation === "rollback" && request.operationToken === published.publicationId
      ),
    { previousPublicationId, indexSyncRequests }
  );

  const wrongRollback = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "rollback",
      operationToken: published.publicationId,
      status: "SUCCEEDED",
      transcriptFingerprint: "9".repeat(64),
      transcriptPath: indexedPathFor(workspace.id, published.publicationId),
    },
    deps
  );
  check(
    "a rollback report still naming the abandoned publication is refused",
    wrongRollback.outcome === "source_mismatch" && (await publicationStatus(published.publicationId)) === "ROLLING_BACK",
    wrongRollback
  );

  const rolledBack = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "rollback",
      operationToken: published.publicationId,
      status: "SUCCEEDED",
      transcriptFingerprint: "m".repeat(64),
      transcriptPath: restoredPath,
    },
    deps
  );
  check(
    "rollback completes once search holds the previous source",
    rolledBack.outcome === "rolled_back" && (await publicationStatus(published.publicationId)) === "ROLLED_BACK",
    rolledBack
  );

  await rollbackPublication(published.publicationId, workspace.id, deps);
  check(
    "replaying a finished rollback leaves the pointer alone",
    pointerIsRestored(await readIndexPointer(CATALOG_ID, AUDIO_HASH))
  );

  // Restore the successful publication for the ordinary unpublish/republish
  // path below; the checks above deliberately exercised its recovery states.
  if (pointerBefore) await writeIndexPointer(pointerBefore);
  await prisma.transcriptPublication.update({
    where: { id: published.publicationId },
    data: { status: "SUCCEEDED" },
  });
  await prisma.transcriptWorkspace.update({
    where: { id: workspace.id },
    data: {
      readerPublicationId: published.publicationId,
      searchPublicationId: published.publicationId,
    },
  });

  // --- republishing an unchanged snapshot ----------------------------------
  await unpublishTranscript({ catalogId: CATALOG_ID, audioHash: AUDIO_HASH }, deps);
  check(
    "unpublishing takes the reader off the transcript",
    (await resolveReaderTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "withheld"
  );
  check(
    "unpublishing restores the machine search source and removes the correction pointer",
    (await resolveSearchTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "machine" &&
      (await readIndexPointer(CATALOG_ID, AUDIO_HASH)) === null
  );
  const ordinaryWithdrawal = await prisma.transcriptWorkspace.findUniqueOrThrow({
    where: { id: workspace.id },
    select: { readerPublicationId: true, searchPublicationId: true, searchWithdrawalId: true, searchWithdrawalJobId: true },
  });
  check(
    "ordinary unpublish clears both stored pointers and waits for its search job",
    ordinaryWithdrawal.readerPublicationId === null &&
      ordinaryWithdrawal.searchPublicationId === null &&
      ordinaryWithdrawal.searchWithdrawalId !== null &&
      ordinaryWithdrawal.searchWithdrawalJobId !== null &&
      indexSyncRequests.some(
        (request) => request.operation === "withdraw" && request.operationToken === ordinaryWithdrawal.searchWithdrawalId
      ),
    ordinaryWithdrawal
  );
  const ordinaryWithdrawalResult = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "withdraw",
      operationToken: ordinaryWithdrawal.searchWithdrawalId!,
      status: "SUCCEEDED",
      transcriptFingerprint: "m".repeat(64),
      transcriptPath: machineIndexedPath,
    },
    deps
  );
  check("ordinary unpublish completes after search confirms machine text", ordinaryWithdrawalResult.outcome === "withdrawn", ordinaryWithdrawalResult);

  const requestsBeforeRepublish = indexSyncRequests.length;
  const republished = await publishTranscript({
    catalogId: CATALOG_ID,
    audioHash: AUDIO_HASH,
    userId: alice.id,
  }, deps);
  check(
    "republishing unchanged text creates and indexes a new snapshot",
    republished.publicationId !== published.publicationId &&
      republished.status === "ACTIVATING" &&
      indexSyncRequests.slice(requestsBeforeRepublish).some(
        (request) => request.operation === "publish" && request.operationToken === republished.publicationId
      ),
    republished
  );
  const republishedResult = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "publish",
      operationToken: republished.publicationId,
      status: "SUCCEEDED",
      transcriptFingerprint: "c".repeat(64),
      transcriptPath: indexedPathFor(workspace.id, republished.publicationId),
    },
    deps
  );
  const republishedReader = await resolveReaderTranscriptSource(CATALOG_ID, AUDIO_HASH);
  const republishedSearch = await resolveSearchTranscriptSource(CATALOG_ID, AUDIO_HASH);
  check(
    "republishing makes the new snapshot current for readers and search together",
    republishedResult.outcome === "published" &&
      republishedReader.kind === "publication" && republishedReader.publicationId === republished.publicationId &&
      republishedSearch.kind === "publication" && republishedSearch.publicationId === republished.publicationId,
    republishedResult
  );
  const delayedUnpublishReport = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "withdraw",
      operationToken: ordinaryWithdrawal.searchWithdrawalId!,
      status: "SUCCEEDED",
      transcriptPath: machineIndexedPath,
    },
    deps
  );
  check(
    "a delayed completed unpublish report cannot withdraw the new publication",
    delayedUnpublishReport.outcome === "ignored" &&
      (await readIndexPointer(CATALOG_ID, AUDIO_HASH))?.publication_id === republished.publicationId,
    delayedUnpublishReport
  );

  // --- archive and recreate ------------------------------------------------
  console.log("\narchiving a mis-started workspace");

  let archiveRefused: string | null = null;
  try {
    await archiveWorkspace({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      userId: alice.id,
      reason: "wrong source",
    });
  } catch (error) {
    archiveRefused = (error as { code?: string }).code ?? null;
  }
  check(
    "archiving refuses a workspace that still backs a publication",
    archiveRefused === "PUBLICATION_ACTIVE",
    archiveRefused
  );

  // A withdrawal interrupted after its intent commits must leave search on the
  // correction the reader has already released, and must be resumable.
  await prisma.transcriptWorkspace.update({
    where: { id: workspace.id },
    data: {
      searchPublicationId: null,
      readerPublicationId: null,
      searchWithdrawalId: randomUUID(),
    },
  });
  check(
    "an interrupted withdrawal leaves search ahead of the reader",
    (await readIndexPointer(CATALOG_ID, AUDIO_HASH)) !== null &&
      (await resolveReaderTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "withheld"
  );

  let publishDuringWithdrawal: string | null = null;
  try {
    await publishTranscript({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      userId: alice.id,
    }, deps);
  } catch (error) {
    publishDuringWithdrawal = (error as { code?: string }).code ?? null;
  }
  check(
    "an unfinished withdrawal blocks publication",
    publishDuringWithdrawal === "PUBLICATION_IN_FLIGHT",
    publishDuringWithdrawal
  );

  let archiveDuringWithdrawal: string | null = null;
  try {
    await archiveWorkspace({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      userId: alice.id,
      reason: "must wait for withdrawal",
    });
  } catch (error) {
    archiveDuringWithdrawal = (error as { code?: string }).code ?? null;
  }
  check(
    "an unfinished withdrawal blocks archive and workspace replacement",
    archiveDuringWithdrawal === "WORKSPACE_LOCKED",
    archiveDuringWithdrawal
  );

  // Concurrent retries join the same generation; neither can outlive it and
  // delete a pointer written after that generation completed.
  await Promise.all([
    unpublishTranscript({ catalogId: CATALOG_ID, audioHash: AUDIO_HASH }, deps),
    unpublishTranscript({ catalogId: CATALOG_ID, audioHash: AUDIO_HASH }, deps),
  ]);
  const pendingWithdrawal = await prisma.transcriptWorkspace.findUniqueOrThrow({
    where: { id: workspace.id },
    select: { searchWithdrawalId: true, searchWithdrawalJobId: true },
  });
  check(
    "withdrawal keeps its intent until search confirms it",
    pendingWithdrawal.searchWithdrawalId !== null &&
      pendingWithdrawal.searchWithdrawalJobId !== null &&
      indexSyncRequests.some(
        (request) =>
          request.operation === "withdraw" && request.operationToken === pendingWithdrawal.searchWithdrawalId
      ),
    { pendingWithdrawal, indexSyncRequests }
  );
  check(
    "a stale withdrawal report is ignored",
    (
      await completeIndexSync(
        {
          catalogId: CATALOG_ID,
          audioHash: AUDIO_HASH,
          operation: "withdraw",
          operationToken: randomUUID(),
          status: "SUCCEEDED",
          transcriptPath: machineIndexedPath,
        },
        deps
      )
    ).outcome === "ignored"
  );
  const withdrawn = await completeIndexSync(
    {
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      operation: "withdraw",
      operationToken: pendingWithdrawal.searchWithdrawalId!,
      status: "SUCCEEDED",
      transcriptFingerprint: "m".repeat(64),
      transcriptPath: machineIndexedPath,
    },
    deps
  );
  check("withdrawal completes once search holds the machine text", withdrawn.outcome === "withdrawn", withdrawn);
  check(
    "resuming clears the intent",
    (
      await prisma.transcriptWorkspace.findUniqueOrThrow({
        where: { id: workspace.id },
        select: { searchWithdrawalId: true },
      })
    ).searchWithdrawalId === null
  );
  check(
    "unpublishing restores machine search and withholds the corrected reader transcript",
    (await resolveSearchTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "machine" &&
      (await resolveReaderTranscriptSource(CATALOG_ID, AUDIO_HASH)).kind === "withheld"
  );
  check("withdrawing removes the index pointer", (await readIndexPointer(CATALOG_ID, AUDIO_HASH)) === null);

  let reasonRequired = false;
  try {
    await archiveWorkspace({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      userId: alice.id,
      reason: "   ",
    });
  } catch (error) {
    reasonRequired = (error as { code?: string }).code === "EMPTY_TEXT";
  }
  check("archiving needs a reason", reasonRequired);

  const archived = await archiveWorkspace({
    catalogId: CATALOG_ID,
    audioHash: AUDIO_HASH,
    userId: alice.id,
    reason: "wrong source was frozen",
  });
  check("the workspace is archived, not deleted", archived.status === "ARCHIVED", archived.status);
  check(
    "its history survives",
    (await prisma.transcriptSpanDecision.count({
      where: { workspaceId: archived.id },
    })) > 0
  );

  const restarted = await startWorkspace({
    catalogId: CATALOG_ID,
    audioHash: AUDIO_HASH,
    transcriptsPath: path.join(transcriptsDir, `transcripts_${CATALOG_ID}`),
    userId: bob.id,
  });
  check("a new workspace can be started for the same recording", restarted.id !== archived.id);
  check(
    "the archived workspace is still there for audit",
    (await prisma.transcriptWorkspace.count({
      where: { audioHash: AUDIO_HASH },
    })) === 2
  );

  // --- gaps as pieces (ADR 0018) --------------------------------------------
  console.log("\ngaps as pieces");
  {
    const { storeWorkspaceGaps } = await import("@/lib/correction/store-gaps");
    const { loadSpanSummaries } = await import("@/lib/correction/span-summaries");
    const { loadSpanFlags } = await import("@/lib/correction/flag-service");
    const gapHash = createHash("sha256").update(randomUUID()).digest("hex");
    const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
    const gapWorkspace = await prisma.transcriptWorkspace.create({
      data: {
        workflowGroupId: CATALOG_ID,
        audioHash: gapHash,
        sourceBackend: BACKEND,
        sourceFingerprint: "0".repeat(64),
        spanCount: 3,
        spanDurationSeconds: 18,
        segmentationVersion: SEGMENTATION_VERSION,
        segmentationParams: SEGMENTATION_PARAMS,
        sourceChunkCount: 1,
        stagedAudioPath: writeStagedAudio(gapHash, 60),
        stagedAudioSize: BigInt(44 + 60 * SAMPLE_RATE * 2),
        stagedAudioSha256: "0".repeat(64),
      },
    });
    // A check as it was started before gaps were pieces: speech at 12-25 s
    // and 40-45 s of a minute, so ten seconds or more lie before, between and
    // after, and three marks made on those stretches under ADR 0017.
    const segmentIds: string[] = [];
    for (const [ordinal, start, end] of [[0, 12, 20], [1, 20, 25], [2, 40, 45]]) {
      const span = await prisma.transcriptSpan.create({
        data: {
          workspaceId: gapWorkspace.id, ordinal, startSeconds: start, endSeconds: end,
          originalText: "text", originalTextHash: hashOf("text"),
          chunkOrdinal: 0, firstRegionIndex: ordinal, lastRegionIndex: ordinal,
          startSample: seconds(start), endSample: seconds(end),
          speechRegions: [[seconds(start), seconds(end)]], machineWords: [],
        },
      });
      const revision = await prisma.transcriptSpanRevision.create({
        data: {
          workspaceId: gapWorkspace.id, spanId: span.id, text: "text", textHash: hashOf("text"),
          authorId: null, origin: "MACHINE", guideRevisionId: guide.revisionId!,
        },
      });
      await prisma.transcriptSpan.update({ where: { id: span.id }, data: { currentRevisionId: revision.id } });
      segmentIds.push(span.id);
    }
    const mark = (userId: string, start: number, end: number, kind: "NOTHING_TO_TRANSCRIBE" | "SPEECH_MISSING" | null) =>
      prisma.transcriptGapMarkEvent.create({
        data: {
          workspaceId: gapWorkspace.id, startSample: seconds(start), endSample: seconds(end), kind,
          actorKey: userId, userId,
        },
      });
    await mark(alice.id, 0, 12, "SPEECH_MISSING");
    await mark(alice.id, 0, 12, null);
    await mark(alice.id, 25, 40, "NOTHING_TO_TRANSCRIBE");
    await mark(bob.id, 45, 60, "SPEECH_MISSING");

    const pieces = () =>
      prisma.transcriptSpan.findMany({
        where: { workspaceId: gapWorkspace.id },
        orderBy: { ordinal: "asc" },
        select: {
          id: true, kind: true, ordinal: true, startSeconds: true, endSeconds: true,
          chunkOrdinal: true, originalText: true, currentRevisionId: true,
        },
      });
    const shape = (rows: Awaited<ReturnType<typeof pieces>>) =>
      JSON.stringify(rows.map((row) => [row.kind, row.ordinal, row.startSeconds, row.endSeconds]));

    const planned = await storeWorkspaceGaps(gapWorkspace.id, seconds(60), { apply: false });
    check(
      "a dry run says what it would store and writes nothing",
      planned.status === "planned" && planned.gaps === 3 && planned.segments === 3 &&
        planned.marks.approvals === 1 && planned.marks.flags === 1 &&
        shape(await pieces()) === JSON.stringify([["SEGMENT", 0, 12, 20], ["SEGMENT", 1, 20, 25], ["SEGMENT", 2, 40, 45]]),
      planned
    );

    // The VAD pads its last window, so the last segment may end a little
    // after the audio does. Such a check has no gap after it.
    const overhang = await storeWorkspaceGaps(gapWorkspace.id, seconds(45) - 6591, { apply: false });
    const tooShort = await storeWorkspaceGaps(gapWorkspace.id, seconds(43), { apply: false }).then(
      () => null,
      (error: Error) => error.message
    );
    check(
      "a last segment may end up to a second after the audio; more is refused",
      overhang.status === "planned" && overhang.gaps === 2 && tooShort !== null,
      { overhang, tooShort }
    );

    const archive = (archivedAt: Date | null) =>
      prisma.transcriptWorkspace.update({
        where: { id: gapWorkspace.id },
        data: { status: archivedAt ? "ARCHIVED" : "ACTIVE", archivedAt },
      });
    await archive(new Date());
    const notLive = await storeWorkspaceGaps(gapWorkspace.id, seconds(60), { apply: true }).then(
      () => null,
      (error: Error) => error.message
    );
    await archive(null);
    check(
      "an archived workspace is not converted",
      notLive !== null && (await pieces()).length === 3,
      notLive
    );

    const stored = await storeWorkspaceGaps(gapWorkspace.id, seconds(60), { apply: true });
    const after = await pieces();
    check(
      "the gaps are stored as pieces, in the order of the recording",
      stored.status === "stored" && stored.gaps === 3 &&
        shape(after) === JSON.stringify([
          ["GAP", 0, 0, 12], ["SEGMENT", 1, 12, 20], ["SEGMENT", 2, 20, 25],
          ["GAP", 3, 25, 40], ["SEGMENT", 4, 40, 45], ["GAP", 5, 45, 60],
        ]),
      { stored, after }
    );
    check(
      "the segments are the rows that were there, in the order they were in",
      JSON.stringify(after.filter((row) => row.kind === "SEGMENT").map((row) => row.id)) === JSON.stringify(segmentIds)
    );
    check(
      "a gap has an empty machine revision and no chunk",
      after
        .filter((row) => row.kind === "GAP")
        .every((row) => row.chunkOrdinal === null && row.originalText === "" && row.currentRevisionId !== null) &&
        (await prisma.transcriptSpanRevision.count({
          where: { workspaceId: gapWorkspace.id, origin: "MACHINE", text: "", guideRevisionId: guide.revisionId! },
        })) === 3
    );
    const counted = await prisma.transcriptWorkspace.findUniqueOrThrow({
      where: { id: gapWorkspace.id },
      select: { spanCount: true, spanDurationSeconds: true },
    });
    check(
      "the workspace counts all its pieces",
      counted.spanCount === 6 && counted.spanDurationSeconds === 60,
      counted
    );

    const summaries = await loadSpanSummaries(gapWorkspace.id);
    const flags = await loadSpanFlags(summaries.map((row) => row.id));
    check(
      "a mark is carried over as what it said: an approval of the empty text, or the transcription-missing flag",
      stored.marks.approvals === 1 && stored.marks.flags === 1 && stored.marks.notCarried.length === 0 &&
        summaries[0].summary.state === "not_reviewed" && (flags.get(summaries[0].id) ?? []).length === 0 &&
        summaries[3].kind === "GAP" && summaries[3].summary.state === "needs_second_approval" &&
        summaries[3].summary.approverIds[0] === alice.id &&
        (flags.get(summaries[5].id) ?? []).some((flag) => flag.kind === "TRANSCRIPTION_MISSING" && flag.actorKey === bob.id),
      { marks: stored.marks, states: summaries.map((row) => row.summary.state) }
    );

    const again = await storeWorkspaceGaps(gapWorkspace.id, seconds(60), { apply: true });
    check(
      "a second run stores and records nothing more",
      again.status === "already_stored" && shape(await pieces()) === shape(after) &&
        (await prisma.transcriptSpanDecision.count({ where: { workspaceId: gapWorkspace.id } })) === 1 &&
        (await prisma.transcriptSpanFlagEvent.count({ where: { workspaceId: gapWorkspace.id } })) === 1,
      again
    );

    // A run that stopped before carrying a mark, and an objection to the gap
    // in between: the old "nothing to transcribe" must not come after it.
    await recordDecision({
      workspaceId: gapWorkspace.id, spanId: summaries[0].id, userId: bob.id, kind: "DISAPPROVE",
      expectedRevisionId: summaries[0].currentRevision!.id,
      playback: { heardFraction: 1, minPlaybackRate: 1, maxPlaybackRate: 1 },
    });
    const lateMark = await mark(alice.id, 0, 12, "NOTHING_TO_TRANSCRIBE");
    const retried = await storeWorkspaceGaps(gapWorkspace.id, seconds(60), { apply: true });
    const objected = (await loadSpanSummaries(gapWorkspace.id))[0];
    check(
      "a mark is not carried onto a gap people have decided on since it was stored",
      retried.marks.notCarried.length === 1 && retried.marks.approvals === 1 &&
        objected.summary.approverIds.length === 0 &&
        (await prisma.transcriptSpanDecision.count({ where: { spanId: summaries[0].id } })) === 1,
      { marks: retried.marks, state: objected.summary }
    );
    await prisma.transcriptGapMarkEvent.delete({ where: { id: lateMark.id } });

    // A gap is settled like any piece, and nobody has to listen to it first.
    await recordDecision({
      workspaceId: gapWorkspace.id, spanId: summaries[3].id, userId: bob.id, kind: "APPROVE",
      expectedRevisionId: summaries[3].currentRevision!.id,
      playback: { heardFraction: 0, minPlaybackRate: 1, maxPlaybackRate: 1 },
    });
    const typed = await saveAndApprove({
      workspaceId: gapWorkspace.id, spanId: summaries[5].id, userId: alice.id,
      expectedRevisionId: summaries[5].currentRevision!.id, text: "Dotaz z publika.",
      playback: { heardFraction: 0.5, minPlaybackRate: 1, maxPlaybackRate: 1 },
    });
    const settled = await loadSpanSummaries(gapWorkspace.id);
    check(
      "two approvals of its empty text finish a gap, and text can be written into one",
      settled[3].summary.state === "done" &&
        settled[5].currentRevision?.text === "Dotaz z publika." && typed.state === "needs_second_approval",
      settled.map((row) => row.summary.state)
    );

    // The carried approval was of the gap's empty text. Once somebody writes
    // into that gap, a later run replays it and approves nothing new.
    await saveAndApprove({
      workspaceId: gapWorkspace.id, spanId: summaries[3].id, userId: bob.id,
      expectedRevisionId: summaries[3].currentRevision!.id, text: "Přestávka.",
      playback: { heardFraction: 1, minPlaybackRate: 1, maxPlaybackRate: 1 },
    });
    const decisionsBefore = await prisma.transcriptSpanDecision.count({ where: { workspaceId: gapWorkspace.id } });
    const afterEdit = await storeWorkspaceGaps(gapWorkspace.id, seconds(60), { apply: true });
    const edited = (await loadSpanSummaries(gapWorkspace.id))[3];
    check(
      "a run after the gap's text changed replays the carried mark and approves nothing new",
      afterEdit.marks.notCarried.length === 0 &&
        (await prisma.transcriptSpanDecision.count({ where: { workspaceId: gapWorkspace.id } })) === decisionsBefore &&
        edited.summary.state === "needs_second_approval" && edited.summary.approverIds.join() === bob.id,
      { marks: afterEdit.marks, state: edited.summary }
    );

    async function refused(data: Record<string, unknown>): Promise<boolean> {
      try {
        await prisma.transcriptSpan.create({
          data: {
            workspaceId: gapWorkspace.id, ordinal: 99, startSeconds: 0, endSeconds: 1,
            originalText: "", originalTextHash: hashOf(""), startSample: 0, endSample: seconds(1),
            speechRegions: [], machineWords: [], ...data,
          } as Parameters<typeof prisma.transcriptSpan.create>[0]["data"],
        });
      } catch {
        return true;
      }
      await prisma.transcriptSpan.deleteMany({ where: { workspaceId: gapWorkspace.id, ordinal: 99 } });
      return false;
    }
    check(
      "the database keeps a gap a gap and a segment a segment",
      (await refused({ kind: "GAP", speechRegions: [[0, 1]] })) &&
        (await refused({ kind: "GAP", chunkOrdinal: 0, firstRegionIndex: 0, lastRegionIndex: 0 })) &&
        (await refused({ kind: "GAP", originalText: "text" })) &&
        (await refused({ kind: "SEGMENT" })) &&
        (await refused({ chunkOrdinal: 0, firstRegionIndex: 0, lastRegionIndex: 0 })) &&
        !(await refused({ kind: "GAP" }))
    );

    // Gone again, so the overviews below count only their own workspaces.
    const mine = { workspaceId: gapWorkspace.id };
    await prisma.transcriptSpanFlagEvent.deleteMany({ where: mine });
    await prisma.transcriptGapMarkEvent.deleteMany({ where: mine });
    await prisma.transcriptSpanDecision.deleteMany({ where: mine });
    await prisma.transcriptSpan.updateMany({ where: mine, data: { currentRevisionId: null } });
    await prisma.transcriptSpanRevision.deleteMany({ where: mine });
    await prisma.transcriptSpan.deleteMany({ where: mine });
    await prisma.transcriptWorkspace.delete({ where: { id: gapWorkspace.id } });
  }

  // --- deleting a participant ---------------------------------------------
  console.log("\ndeleting a participant");

  // Give the account being deleted a revision of its own, so the check below
  // is about attribution surviving rather than about an absent author.
  const bobSpan = (await listSpans(restarted.id)).spans[0];
  const bobRevision = await saveAndApprove({
    playback: HEARD,
    workspaceId: restarted.id,
    spanId: bobSpan.id,
    userId: bob.id,
    expectedRevisionId: bobSpan.revisionId,
    text: "bob wrote this",
  });

  const beforeDeletion = (await listSpans(workspace.id)).spans[0];
  await prisma.user.delete({ where: { id: bob.id } });
  const afterDeletion = (await listSpans(workspace.id)).spans[0];

  check(
    "a deleted participant's approval survives",
    afterDeletion.state === beforeDeletion.state && afterDeletion.state === "done",
    { before: beforeDeletion.state, after: afterDeletion.state }
  );
  check(
    "two distinct people still count as two",
    afterDeletion.approverIds.length === 2,
    afterDeletion.approverIds.length
  );
  check(
    "the decision row is kept, with the account reference cleared",
    (await prisma.transcriptSpanDecision.count({
      where: { actorKey: bob.id, userId: null },
    })) > 0
  );
  check(
    "a deleted editor's revision still names them",
    (await prisma.transcriptSpanRevision.count({
      where: { id: bobRevision.revisionId, actorKey: bob.id, authorId: null },
    })) === 1
  );
  check(
    "span history still attributes that revision to the deleted account",
    (await listSpanHistory(restarted.id, bobSpan.id)).some(
      (entry) => entry.kind === "revision" && entry.userId === bob.id
    )
  );

  // --- span states, straight from the database -----------------------------
  console.log("\nspan states");
  {
    const { loadSpanSummaries } = await import("@/lib/correction/span-summaries");
    const {
      findNextSpan,
      loadSpanStrip,
      loadWorkspaceAggregates,
    } = await import("@/lib/correction/span-queries");

    const stateWorkspace = await prisma.transcriptWorkspace.create({
      data: {
        workflowGroupId: CATALOG_ID,
        audioHash: createHash("sha256").update(randomUUID()).digest("hex"),
        sourceBackend: BACKEND,
        sourceFingerprint: "0".repeat(64),
        segmentationVersion: SEGMENTATION_VERSION,
        segmentationParams: SEGMENTATION_PARAMS,
        sourceChunkCount: 1,
        stagedAudioPath: "/state-smoke.wav",
        stagedAudioSize: BigInt(44),
        stagedAudioSha256: "0".repeat(64),
      },
    });

    // One span per scenario, each ten seconds long, so the aggregate checks
    // below can count audio as well as spans.
    let nextOrdinal = 0;
    async function makeSpan(text = "text") {
      const ordinal = nextOrdinal++;
      const span = await prisma.transcriptSpan.create({
        data: {
          workspaceId: stateWorkspace.id,
          ordinal,
          startSeconds: ordinal * 10,
          endSeconds: ordinal * 10 + 10,
          originalText: text,
          originalTextHash: createHash("sha256").update(text).digest("hex"),
          chunkOrdinal: ordinal, firstRegionIndex: ordinal, lastRegionIndex: ordinal,
          startSample: seconds(ordinal * 10), endSample: seconds(ordinal * 10 + 10),
          speechRegions: [[seconds(ordinal * 10), seconds(ordinal * 10 + 10)]],
          machineWords: [],
        },
      });
      const revision = await newRevision(span.id, text, null);
      return { span, revision };
    }
    async function newRevision(spanId: string, text: string, previousRevisionId: string | null) {
      const revision = await prisma.transcriptSpanRevision.create({
        data: {
          workspaceId: stateWorkspace.id,
          spanId,
          text,
          textHash: createHash("sha256").update(text).digest("hex"),
          previousRevisionId,
          origin: previousRevisionId ? "MANUAL" : "MACHINE",
          guideRevisionId: guide.revisionId!,
        },
      });
      await prisma.transcriptSpan.update({ where: { id: spanId }, data: { currentRevisionId: revision.id } });
      return revision;
    }
    async function decide(
      spanId: string,
      revisionId: string,
      actor: string,
      kind: "APPROVE" | "DISAPPROVE" | "WITHDRAW"
    ) {
      await prisma.transcriptSpanDecision.create({
        data: {
          workspaceId: stateWorkspace.id, spanId, revisionId, actorKey: actor, kind,
          commandName: kind.toLowerCase(), commandDigest: "0".repeat(64),
          ...(kind === "WITHDRAW" ? {} : HEARD),
        },
      });
    }

    const untouched = await makeSpan();
    const oneApproval = await makeSpan();
    await decide(oneApproval.span.id, oneApproval.revision.id, "alice", "APPROVE");

    const twoApprovals = await makeSpan();
    await decide(twoApprovals.span.id, twoApprovals.revision.id, "alice", "APPROVE");
    await decide(twoApprovals.span.id, twoApprovals.revision.id, "bob", "APPROVE");

    const sameTwice = await makeSpan();
    await decide(sameTwice.span.id, sameTwice.revision.id, "alice", "APPROVE");
    await decide(sameTwice.span.id, sameTwice.revision.id, "alice", "APPROVE");

    const outvoted = await makeSpan();
    for (const actor of ["alice", "bob", "carol"]) {
      await decide(outvoted.span.id, outvoted.revision.id, actor, "APPROVE");
    }
    await decide(outvoted.span.id, outvoted.revision.id, "dave", "DISAPPROVE");

    // An approval made after an objection answers it.
    const answered = await makeSpan();
    await decide(answered.span.id, answered.revision.id, "dave", "DISAPPROVE");
    await decide(answered.span.id, answered.revision.id, "alice", "APPROVE");
    const answeredTwice = await makeSpan();
    await decide(answeredTwice.span.id, answeredTwice.revision.id, "dave", "DISAPPROVE");
    await decide(answeredTwice.span.id, answeredTwice.revision.id, "alice", "APPROVE");
    await decide(answeredTwice.span.id, answeredTwice.revision.id, "bob", "APPROVE");

    const changedMind = await makeSpan();
    await decide(changedMind.span.id, changedMind.revision.id, "alice", "DISAPPROVE");
    await decide(changedMind.span.id, changedMind.revision.id, "alice", "APPROVE");
    await decide(changedMind.span.id, changedMind.revision.id, "bob", "APPROVE");

    const withdrawn = await makeSpan();
    await decide(withdrawn.span.id, withdrawn.revision.id, "alice", "APPROVE");
    await decide(withdrawn.span.id, withdrawn.revision.id, "bob", "DISAPPROVE");
    await decide(withdrawn.span.id, withdrawn.revision.id, "bob", "WITHDRAW");

    // The same instant for both rows: the write order, not the clock, decides.
    const tied = await makeSpan();
    const instant = new Date();
    await decide(tied.span.id, tied.revision.id, "alice", "APPROVE");
    await decide(tied.span.id, tied.revision.id, "bob", "APPROVE");
    await decide(tied.span.id, tied.revision.id, "bob", "WITHDRAW");
    await prisma.transcriptSpanDecision.updateMany({
      where: { spanId: tied.span.id },
      data: { createdAt: instant },
    });

    // Approved twice, then edited, then edited back to the original wording.
    const revived = await makeSpan("wording");
    await decide(revived.span.id, revived.revision.id, "alice", "APPROVE");
    await decide(revived.span.id, revived.revision.id, "bob", "APPROVE");
    const edited = await newRevision(revived.span.id, "other wording", revived.revision.id);
    await newRevision(revived.span.id, "wording", edited.id);

    const states = new Map(
      (await loadSpanSummaries(stateWorkspace.id)).map((row) => [row.id, row.summary])
    );
    const stateOf = (spanId: string) => states.get(spanId)?.state;

    check("a span nobody decided on is not reviewed", stateOf(untouched.span.id) === "not_reviewed");
    check(
      "one approval needs a second",
      stateOf(oneApproval.span.id) === "needs_second_approval" &&
        states.get(oneApproval.span.id)?.approverIds.join() === "alice"
    );
    check("two distinct people finish a span", stateOf(twoApprovals.span.id) === "done");
    check(
      "the same person twice counts once",
      stateOf(sameTwice.span.id) === "needs_second_approval" &&
        states.get(sameTwice.span.id)?.approverIds.length === 1
    );
    check(
      "approvals made before an objection do not outvote it",
      stateOf(outvoted.span.id) === "needs_attention" && states.get(outvoted.span.id)?.isDone === false
    );
    check(
      "an approval after an objection answers it",
      stateOf(answered.span.id) === "needs_second_approval" &&
        states.get(answered.span.id)?.disapproverIds.length === 0 &&
        states.get(answered.span.id)?.approverIds.join() === "alice",
      states.get(answered.span.id)
    );
    check("an answered span is done with two approvals", stateOf(answeredTwice.span.id) === "done");
    check(
      "a person's latest decision replaces their earlier one",
      stateOf(changedMind.span.id) === "done" && states.get(changedMind.span.id)?.disapproverIds.length === 0
    );
    check(
      "a withdrawal leaves no effective decision",
      stateOf(withdrawn.span.id) === "needs_second_approval" &&
        states.get(withdrawn.span.id)?.disapproverIds.length === 0
    );
    check(
      "the write order breaks a timestamp tie",
      stateOf(tied.span.id) === "needs_second_approval" &&
        states.get(tied.span.id)?.approverIds.join() === "alice"
    );
    check(
      "old approvals never revive after the wording returns",
      stateOf(revived.span.id) === "not_reviewed"
    );

    // The revision override answers for the revision a replayed command named.
    const replayed = await loadSpanDecisionSummariesFor(revived.span.id, revived.revision.id);
    check("a named revision keeps the decisions it was given", replayed === "done", replayed);

    // Aggregates, the strip and the walk to the next span read the same states.
    const aggregate = (await loadWorkspaceAggregates([stateWorkspace.id], "alice")).get(stateWorkspace.id);
    check("the aggregate counts every span", aggregate?.spanCount === nextOrdinal, aggregate?.spanCount);
    check(
      "the aggregate counts states",
      aggregate?.counts.done === 3 &&
        aggregate.counts.needs_attention === 1 &&
        aggregate.counts.needs_second_approval === 5 &&
        aggregate.counts.not_reviewed === 2,
      aggregate?.counts
    );
    check(
      "the aggregate counts audio, not just spans",
      aggregate?.seconds.done === 30 && aggregate.totalSeconds === nextOrdinal * 10,
      aggregate?.seconds
    );
    check(
      "the aggregate knows this person's share",
      aggregate?.mine.approved === 9 &&
        aggregate.mine.disapproved === 0 &&
        aggregate.mine.waitingOnOthers === 5 &&
        aggregate.mine.open === 3,
      aggregate?.mine
    );

    const bobAggregate = (await loadWorkspaceAggregates([stateWorkspace.id], "bob")).get(stateWorkspace.id);
    check("a different person sees their own share", bobAggregate?.mine.approved === 4, bobAggregate?.mine);

    const next = await findNextSpan(stateWorkspace.id, "alice");
    check("resuming opens the first span that wants this person", next?.spanId === untouched.span.id, next);
    const afterFirst = await findNextSpan(stateWorkspace.id, "alice", { afterOrdinal: untouched.span.ordinal });
    check(
      "a disputed span wants the people who approved it before the objection",
      afterFirst?.spanId === outvoted.span.id,
      afterFirst
    );
    const afterDisputed = await findNextSpan(stateWorkspace.id, "alice", { afterOrdinal: outvoted.span.ordinal });
    check("next opens the following span that wants this person", afterDisputed?.spanId === revived.span.id, afterDisputed);
    const objector = await findNextSpan(stateWorkspace.id, "dave", { afterOrdinal: untouched.span.ordinal });
    check(
      "a disputed span does not want the person objecting to it",
      objector !== null && objector.spanId !== outvoted.span.id,
      objector
    );
    const wrapped = await findNextSpan(stateWorkspace.id, "alice", { afterOrdinal: revived.span.ordinal });
    check("next wraps round to the start", wrapped?.spanId === untouched.span.id, wrapped);

    const attention = await findNextSpan(stateWorkspace.id, "alice", { kind: "needs_attention" });
    check("next of a state finds the disputed span", attention?.spanId === outvoted.span.id, attention);
    const attentionAgain = await findNextSpan(stateWorkspace.id, "alice", {
      kind: "needs_attention",
      afterOrdinal: outvoted.span.ordinal,
    });
    check(
      "the only span of a kind is found again from itself",
      attentionAgain?.spanId === outvoted.span.id,
      attentionAgain
    );
    const unreviewed = await findNextSpan(stateWorkspace.id, "alice", {
      kind: "not_reviewed",
      afterOrdinal: untouched.span.ordinal,
    });
    check("next of a state skips spans of other states", unreviewed?.spanId === revived.span.id, unreviewed);

    // Somebody finishes a span between two steps: the walk asks the database
    // each time, so it moves on from where the person is, not from a stale list.
    const revivedNow = await prisma.transcriptSpan.findUniqueOrThrow({
      where: { id: revived.span.id },
      select: { currentRevisionId: true },
    });
    await decide(revived.span.id, revivedNow.currentRevisionId as string, "alice", "APPROVE");
    const afterDecision = await findNextSpan(stateWorkspace.id, "alice", {
      afterOrdinal: outvoted.span.ordinal,
    });
    check("a decision made meanwhile is taken into account", afterDecision?.spanId === untouched.span.id, afterDecision);
    await prisma.transcriptSpanDecision.deleteMany({
      where: { spanId: revived.span.id, revisionId: revivedNow.currentRevisionId as string, actorKey: "alice" },
    });

    const strip = await loadSpanStrip(stateWorkspace.id, "alice");
    check(
      "the strip carries every span in order, and what still wants this person",
      strip.length === nextOrdinal &&
        strip[0].spanId === untouched.span.id &&
        strip[0].state === "not_reviewed" &&
        strip[0].wantsMe &&
        !strip[1].wantsMe &&
        strip[4].state === "needs_attention" &&
        strip.filter((row) => row.wantsMe).length === aggregate?.mine.open,
      strip.slice(0, 5)
    );

    async function loadSpanDecisionSummariesFor(spanId: string, revisionId: string) {
      const { loadSpanDecisionSummaries } = await import("@/lib/correction/span-summaries");
      return (await loadSpanDecisionSummaries([spanId], { revisionId })).get(spanId)?.state;
    }
  }

  // --- the catalog overview -------------------------------------------------
  console.log("\nthe catalog overview");
  {
    const { loadCorrectionOverview } = await import("@/lib/correction/overview");

    // A primary recording nobody has started, not yet published to listeners.
    const unstartedHash = createHash("sha256").update(randomUUID()).digest("hex");
    await prisma.catalogEntry.create({
      data: {
        workflowGroupId: CATALOG_ID,
        audioHash: unstartedHash,
        hasArchived: true,
        hasMetadata: true,
        isActionable: true,
        isPublished: false,
        durationHms: "01:30:05",
      },
    });
    const unstartedEvent = await prisma.catalogEvent.create({
      data: {
        workflowGroupId: CATALOG_ID,
        locationId: (await prisma.location.findFirstOrThrow({ where: { workflowGroupId: CATALOG_ID } })).id,
        dateYear: 2027,
        title: "Not started yet",
        createdById: alice.id,
        updatedById: alice.id,
      },
    });
    await prisma.catalogEventRecording.create({
      data: { eventId: unstartedEvent.id, workflowGroupId: CATALOG_ID, audioHash: unstartedHash, isPrimary: true },
    });
    // A second sitting of the same day and place, so the overview numbers the
    // sessions as the catalog's event list does.
    await prisma.catalogEvent.create({
      data: {
        workflowGroupId: CATALOG_ID,
        locationId: unstartedEvent.locationId,
        dateYear: 2027,
        sessionIndex: 2,
        title: "Second sitting",
        createdById: alice.id,
        updatedById: alice.id,
      },
    });

    const overview = await loadCorrectionOverview({
      catalogId: CATALOG_ID,
      actorKey: alice.id,
      canSeeUnreleased: true,
    });

    const live = overview.workspaces.find((item) => item.recording.audioHash === AUDIO_HASH);
    check("a live workspace is listed with its recording", live?.workspaceId === restarted.id, live?.workspaceId);
    check(
      "an archived workspace is not listed",
      !overview.workspaces.some((item) => item.workspaceId === workspace.id)
    );
    check(
      "a workspace with unfinished spans is in progress and unpublished",
      live?.work === "in_progress" && live.reader === "unpublished",
      live
    );
    check(
      "the overview reports the same progress as the page",
      live?.progress?.spanCount === 2 && live.progress.totalSeconds === 12,
      live?.progress
    );
    check("this person's share is reported", live?.mine !== null && live?.touchedByMe === false, live?.mine);
    check("the event and place are named", live?.recording.locationName === "Test place", live?.recording);

    const unstarted = overview.notStarted.items.find((item) => item.recording.audioHash === unstartedHash);
    check(
      "a day with two sittings numbers them as the event list does",
      unstarted?.recording.sessionOrdinal === 1 && unstarted.recording.sessionCount === 2,
      unstarted?.recording
    );
    check(
      "a primary recording nobody started is listed as not started",
      unstarted?.work === "not_started" && overview.notStarted.total === 1,
      overview.notStarted
    );
    check("its length comes from the catalog row", unstarted?.recording.durationSeconds === 5405, unstarted?.recording);
    check(
      "a started recording is not offered as not started",
      !overview.notStarted.items.some((item) => item.recording.audioHash === AUDIO_HASH)
    );
    check(
      "the summary counts hours per tab",
      overview.summary.byTab.not_started.count === 1 &&
        overview.summary.byTab.not_started.seconds === 5405 &&
        overview.summary.byTab.in_progress.count === overview.workspaces.length &&
        overview.summary.byTab.in_progress.seconds ===
          overview.workspaces.reduce((sum, item) => sum + item.recording.durationSeconds, 0),
      overview.summary.byTab
    );

    const limited = await loadCorrectionOverview({
      catalogId: CATALOG_ID,
      actorKey: alice.id,
      canSeeUnreleased: false,
    });
    check(
      "someone who cannot see unreleased material does not see it listed",
      limited.notStarted.total === 0 && limited.workspaces.some((item) => item.recording.audioHash === AUDIO_HASH),
      limited.notStarted
    );

    // The recording is published to listeners but its event is not released:
    // it can be corrected, and nothing about the event is given away.
    const limitedLive = limited.workspaces.find((item) => item.recording.audioHash === AUDIO_HASH);
    check(
      "an unreleased event is not named to someone who may not see it",
      limitedLive?.recording.eventId === null &&
        limitedLive.recording.eventTitle === null &&
        limitedLive.recording.locationName === null &&
        limitedLive.recording.dateYear === null,
      limitedLive?.recording
    );
    await prisma.catalogEvent.update({ where: { id: event.id }, data: { released: true } });
    const released = (
      await loadCorrectionOverview({ catalogId: CATALOG_ID, actorKey: alice.id, canSeeUnreleased: false })
    ).workspaces.find((item) => item.recording.audioHash === AUDIO_HASH);
    check(
      "a released event is named to everyone",
      released?.recording.eventId === event.id && released.recording.locationName === "Test place",
      released?.recording
    );
    await prisma.catalogEvent.update({ where: { id: event.id }, data: { released: false } });

    // Whoever started a recording has taken it up, before any decision.
    await prisma.transcriptWorkspace.update({ where: { id: restarted.id }, data: { startedById: alice.id } });
    const started = (
      await loadCorrectionOverview({ catalogId: CATALOG_ID, actorKey: alice.id, canSeeUnreleased: true })
    ).workspaces.find((item) => item.workspaceId === restarted.id);
    check(
      "starting a workspace counts as this person's activity",
      started?.touchedByMe === true && started.myLastActivityAt !== null,
      started
    );
    await prisma.transcriptWorkspace.update({ where: { id: restarted.id }, data: { startedById: null } });

    // Touching the workspace makes it this person's, and makes them the last actor.
    const touchedSpan = (await listSpans(restarted.id)).spans[1];
    await recordDecision({
    playback: HEARD,
      workspaceId: restarted.id,
      spanId: touchedSpan.id,
      userId: alice.id,
      expectedRevisionId: touchedSpan.revisionId,
      kind: "APPROVE",
    });
    const touched = (
      await loadCorrectionOverview({ catalogId: CATALOG_ID, actorKey: alice.id, canSeeUnreleased: true })
    ).workspaces.find((item) => item.workspaceId === restarted.id);
    check(
      "acting in a workspace makes it this person's",
      touched?.touchedByMe === true && touched.mine?.approved === 1 && touched.mine.waitingOnOthers === 1,
      touched?.mine
    );
    check("the last actor is named", touched?.lastActivity?.actorName != null, touched?.lastActivity);

    // Publish by hand: a snapshot of the current revisions that readers see.
    const currentSpans = await prisma.transcriptSpan.findMany({
      where: { workspaceId: restarted.id },
      orderBy: { ordinal: "asc" },
      select: { id: true, ordinal: true, currentRevisionId: true },
    });
    const publication = await prisma.transcriptPublication.create({
      data: {
        workspaceId: restarted.id,
        workflowGroupId: CATALOG_ID,
        audioHash: AUDIO_HASH,
        status: "SUCCEEDED",
        spans: {
          create: currentSpans.map((span) => ({
            spanId: span.id,
            revisionId: span.currentRevisionId as string,
            ordinal: span.ordinal,
          })),
        },
      },
    });
    await prisma.transcriptWorkspace.update({
      where: { id: restarted.id },
      data: { readerPublicationId: publication.id },
    });
    const statusNow = async () =>
      (await loadCorrectionOverview({ catalogId: CATALOG_ID, actorKey: alice.id, canSeeUnreleased: true })).workspaces.find(
        (item) => item.workspaceId === restarted.id
      );

    // Published with spans still open: the two axes move independently, so
    // the recording is both what readers see and work in progress.
    const published = await statusNow();
    check(
      "a snapshot that matches the live text is current, and the work goes on",
      published?.reader === "current" && published.work === "in_progress",
      published
    );

    const first = (await listSpans(restarted.id)).spans[0];
    await saveAndApprove({
    playback: HEARD,
      workspaceId: restarted.id,
      spanId: first.id,
      userId: alice.id,
      expectedRevisionId: first.revisionId,
      text: "edited after publication",
    });
    const changed = await statusNow();
    check(
      "an edit after publication marks the recording as changed",
      changed?.reader === "stale" && changed.changedSinceReaderPublication === 1,
      changed
    );

    await prisma.transcriptPublication.update({ where: { id: publication.id }, data: { status: "ACTIVATING" } });
    check("a publication on its way is reported as publishing", (await statusNow())?.reader === "publishing");

    await prisma.transcriptWorkspace.update({ where: { id: restarted.id }, data: { readerPublicationId: null } });
    // Publication spans restrict deleting their publication (ADR 0012).
    await prisma.transcriptPublicationSpan.deleteMany({ where: { publicationId: publication.id } });
    await prisma.transcriptPublication.delete({ where: { id: publication.id } });
  }

  console.log("\nprotecting correction work");
  let catalogDeleted = false;
  try {
    await prisma.workflowGroup.delete({ where: { id: CATALOG_ID } });
    catalogDeleted = true;
  } catch {
    // expected: correction rows restrict it
  }
  check("a catalog with correction work cannot be deleted", !catalogDeleted);
  let workspaceDeleted = false;
  try {
    await prisma.transcriptWorkspace.delete({ where: { id: workspace.id } });
    workspaceDeleted = true;
  } catch {
    // expected
  }
  check("a workspace with spans cannot be deleted", !workspaceDeleted);

  // --- the admin overview ---------------------------------------------------
  console.log("\nwho is here now");
  {
    const { clearPresence, loadPresence, recordPresence } = await import("@/lib/correction/presence");
    const { loadCorrectionOverview } = await import("@/lib/correction/overview");

    // The second corrector of the fixture was deleted above; presence
    // belongs to an account, so this is a new one.
    const carol = await prisma.user.create({
      data: { id: `carol-${randomUUID()}`, email: `carol-${randomUUID()}@example.test`, status: "ACTIVE" },
    });
    const [first, second] = await prisma.transcriptSpan.findMany({
      where: { workspaceId: restarted.id },
      orderBy: { ordinal: "asc" },
      take: 2,
    });
    const foreign = await prisma.transcriptSpan.findFirstOrThrow({
      where: { workspaceId: { not: restarted.id } },
    });

    await recordPresence({ workspaceId: restarted.id, userId: carol.id, spanId: second.id, editing: true });
    await recordPresence({ workspaceId: restarted.id, userId: alice.id, spanId: first.id, editing: false });
    const seenByAlice = (await loadPresence([restarted.id], alice.id)).get(restarted.id) ?? [];
    check(
      "a person sees the others and where they are, not themselves",
      seenByAlice.length === 1 &&
        seenByAlice[0].userId === carol.id &&
        seenByAlice[0].spanId === second.id &&
        seenByAlice[0].startSeconds === second.startSeconds &&
        seenByAlice[0].editing,
      seenByAlice
    );

    await recordPresence({ workspaceId: restarted.id, userId: carol.id, spanId: first.id, editing: false });
    const moved = (await loadPresence([restarted.id], alice.id)).get(restarted.id) ?? [];
    check(
      "a later heartbeat moves the person instead of adding a second one",
      moved.length === 1 && moved[0].spanId === first.id && !moved[0].editing,
      moved
    );

    await recordPresence({ workspaceId: restarted.id, userId: carol.id, spanId: foreign.id, editing: true });
    const misplaced = (await loadPresence([restarted.id], alice.id)).get(restarted.id) ?? [];
    check(
      "a span from another workspace is recorded as no span",
      misplaced.length === 1 && misplaced[0].spanId === null && !misplaced[0].editing,
      misplaced
    );

    const overview = await loadCorrectionOverview({ catalogId: CATALOG_ID, actorKey: alice.id, canSeeUnreleased: true });
    const row = overview.workspaces.find((item) => item.workspaceId === restarted.id);
    check(
      "the overview says who is in a recording now",
      row?.present.length === 1 && row.present[0].name !== null,
      row?.present
    );
    check(
      "the overview names the others who worked on a recording, never the asking person",
      row !== undefined && !row.contributorNames.includes(alice.email!.split("@")[0]),
      row?.contributorNames
    );

    await prisma.$executeRaw`
      UPDATE transcript_workspace_presence
      SET seen_at = seen_at - interval '5 minutes'
      WHERE workspace_id = ${restarted.id}::uuid AND user_id = ${carol.id}
    `;
    check(
      "a person not heard from for a while counts as gone",
      ((await loadPresence([restarted.id], alice.id)).get(restarted.id) ?? []).length === 0
    );

    await clearPresence(restarted.id, alice.id);
    check(
      "leaving the page removes the person at once",
      ((await loadPresence([restarted.id], carol.id)).get(restarted.id) ?? []).length === 0
    );
  }

  console.log("\nthe admin overview");
  {
    const { loadCorrectionAdminOverview } = await import("@/lib/correction/admin-overview");

    const [renewed, standing] = await prisma.transcriptSpan.findMany({
      where: { workspaceId: restarted.id, currentRevisionId: { not: null } },
      orderBy: { ordinal: "asc" },
      take: 2,
    });
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    const decideAt = async (
      span: typeof renewed,
      actor: string,
      kind: "DISAPPROVE" | "WITHDRAW",
      createdAt: Date
    ) =>
      prisma.transcriptSpanDecision.create({
        data: {
          workspaceId: restarted.id, spanId: span.id, revisionId: span.currentRevisionId!, actorKey: actor, kind,
          commandName: kind.toLowerCase(), commandDigest: "0".repeat(64), createdAt,
          ...(kind === "WITHDRAW" ? {} : HEARD),
        },
      });
    // One objection was raised first, taken back and raised again; the other
    // has stood since in between.
    await decideAt(renewed, "erin", "DISAPPROVE", daysAgo(5));
    await decideAt(renewed, "erin", "WITHDRAW", daysAgo(4));
    await decideAt(standing, "frank", "DISAPPROVE", daysAgo(3));
    await decideAt(renewed, "erin", "DISAPPROVE", daysAgo(1));

    const admin = await loadCorrectionAdminOverview({
      catalogId: CATALOG_ID,
      actorKey: alice.id,
      canSeeUnreleased: true,
    });
    const disputes = admin.disputes.items.filter((item) => item.audioHash === AUDIO_HASH);
    check(
      "disputes are counted with the list",
      admin.disputes.total === admin.disputes.items.length && disputes.length === 2,
      admin.disputes
    );
    check(
      "a renewed objection is as old as its renewal, not its withdrawn first attempt",
      disputes[0]?.spanId === standing.id &&
        disputes[1]?.spanId === renewed.id &&
        Math.abs((disputes[1].since?.getTime() ?? 0) - daysAgo(1).getTime()) < 60_000,
      disputes
    );
    check(
      "people are listed with the recording they last touched",
      admin.people.length > 0 && admin.people[0].lastAudioHash === AUDIO_HASH,
      admin.people
    );
    const here = admin.contributors[restarted.id] ?? [];
    check(
      "a workspace names its contributors, most recent first",
      here.length > 0 &&
        here.every((person, index) => index === 0 || here[index - 1].lastActivityAt >= person.lastActivityAt),
      here
    );

    // A fix carried into a rebuilt check is credited in a note the system
    // wrote. It is the newest thing in the workspace and nobody's action.
    const { CARRIED_OVER_ACTOR_KEY } = await import("@/lib/correction/system-actor");
    await prisma.transcriptSpanComment.create({
      data: {
        workspaceId: restarted.id,
        spanId: renewed.id,
        revisionId: renewed.currentRevisionId!,
        actorKey: CARRIED_OVER_ACTOR_KEY,
        body: "Převzato z dřívější kontroly přepisu (Alice): „tuhle“ → „tudle“.",
      },
    });
    const withNote = await loadCorrectionAdminOverview({
      catalogId: CATALOG_ID,
      actorKey: alice.id,
      canSeeUnreleased: true,
    });
    const rowOf = (overview: typeof admin) =>
      overview.workspaces.find((item) => item.workspaceId === restarted.id);
    check(
      "a note the system wrote adds no person and is not a recording's last activity",
      withNote.people.length === admin.people.length &&
        (withNote.contributors[restarted.id] ?? []).length === here.length &&
        rowOf(withNote)?.contributorNames.length === rowOf(admin)?.contributorNames.length &&
        rowOf(withNote)?.lastActivity?.at.getTime() === rowOf(admin)?.lastActivity?.at.getTime(),
      { people: withNote.people, row: rowOf(withNote) }
    );
    const carried = (await listSpanHistory(restarted.id, renewed.id)).at(-1);
    check(
      "the note stays in the segment's history under the system's key",
      carried?.kind === "comment" && carried.userId === CARRIED_OVER_ACTOR_KEY && carried.actorName === null,
      carried
    );

    // What a person did in a check that was archived since is still theirs.
    // The first workspace of this recording was archived above.
    const { CARRIED_APPROVE_COMMAND } = await import("@/lib/correction/system-actor");
    const gina = await prisma.user.create({
      data: { id: `gina-${randomUUID()}`, email: `gina-${randomUUID()}@example.test`, name: "Gina", status: "ACTIVE" },
    });
    const oldSpan = await prisma.transcriptSpan.findFirstOrThrow({
      where: { workspaceId: workspace.id, currentRevisionId: { not: null } },
      orderBy: { ordinal: "asc" },
    });
    const approvedAt = daysAgo(2);
    const approveAs = (span: typeof oldSpan, commandName: string) =>
      prisma.transcriptSpanDecision.create({
        data: {
          workspaceId: span.workspaceId, spanId: span.id, revisionId: span.currentRevisionId!,
          actorKey: gina.id, userId: gina.id, kind: "APPROVE",
          commandName, commandDigest: "0".repeat(64), createdAt: approvedAt, ...HEARD,
        },
      });
    const ginaIn = (overview: typeof admin) => overview.people.find((person) => person.name === "Gina");
    const reload = () =>
      loadCorrectionAdminOverview({ catalogId: CATALOG_ID, actorKey: alice.id, canSeeUnreleased: true });
    const oldSeconds = Math.max(oldSpan.endSeconds - oldSpan.startSeconds, 0);

    await approveAs(oldSpan, "approve");
    const withArchived = await reload();
    check(
      "work in an archived check still counts for the person",
      ginaIn(withArchived)?.lastAudioHash === AUDIO_HASH &&
        Math.abs((ginaIn(withArchived)?.approvedSeconds7d ?? 0) - oldSeconds) < 1e-6 &&
        Math.abs((ginaIn(withArchived)?.approvedSeconds30d ?? 0) - oldSeconds) < 1e-6,
      ginaIn(withArchived)
    );
    check(
      "and says nothing about the recording's live check",
      !(withArchived.contributors[restarted.id] ?? []).some((person) => person.name === "Gina") &&
        !(workspace.id in withArchived.contributors) &&
        rowOf(withArchived)?.progress?.seconds.done === rowOf(withNote)?.progress?.seconds.done &&
        rowOf(withArchived)?.lastActivity?.at.getTime() === rowOf(withNote)?.lastActivity?.at.getTime(),
      { contributors: withArchived.contributors, row: rowOf(withArchived) }
    );

    // The rebuild copied that approval into the new check: the same listening.
    await approveAs(renewed, CARRIED_APPROVE_COMMAND);
    const withCarried = await reload();
    check(
      "an approval carried into the rebuilt check is not counted a second time",
      Math.abs((ginaIn(withCarried)?.approvedSeconds30d ?? 0) - oldSeconds) < 1e-6 &&
        (withCarried.contributors[restarted.id] ?? []).some((person) => person.name === "Gina"),
      ginaIn(withCarried)
    );
    const copied = (await listSpanHistory(restarted.id, renewed.id)).find((entry) => entry.userId === gina.id);
    check(
      "the history tells the carried approval from one made in this check",
      copied?.decision === "APPROVE" && copied.carriedOver === true && copied.actorName === "Gina",
      copied
    );
  }

  // --- preparing from a named, word-only source ------------------------------
  console.log("\npreparing a workspace from a named source");
  {
    const transcriptsPath = path.join(transcriptsDir, `transcripts_${CATALOG_ID}`);
    const REMOTE_BACKEND = "gemini-transcribe/gemini-transcribe-1@lang-cs";
    const writeRemote = (model: string, vadSegments: unknown) => {
      const dir = path.join(transcriptsPath, "gemini-transcribe", model, AUDIO_HASH);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "transcript.json"),
        JSON.stringify({
          meta: {
            backend: "gemini-transcribe",
            model: "gemini-transcribe-1",
            audio_filepath: path.join(stagedAudioDir, `${AUDIO_HASH}.wav`),
            duration: 13,
            generation_params: { mode: "verbatim" },
          },
          // Sentences, not decoded chunks; the last word of the first one is
          // stretched across the pause, as such a source writes it.
          segments: [
            {
              start: 0.3,
              end: 6.3,
              text: "Dobrý den všichni.",
              confidence: null,
              words: [
                { word: "Dobrý", start: 0.3, end: 0.7, confidence: null },
                { word: "den", start: 0.7, end: 1.0, confidence: null },
                { word: "všichni.", start: 1.0, end: 6.3, confidence: null },
              ],
            },
            {
              start: 6.3,
              end: 12.5,
              text: "Vítejte na besedě.",
              confidence: null,
              words: [
                { word: "Vítejte", start: 6.3, end: 6.9, confidence: null },
                { word: "na", start: 6.9, end: 7.1, confidence: null },
                { word: "besedě.", start: 7.1, end: 12.5, confidence: null },
              ],
            },
          ],
          ...(vadSegments === undefined ? {} : { vad_segments: vadSegments }),
        })
      );
    };
    writeRemote("gemini-transcribe-1@lang-cs", [
      { start: 0, end: 5 },
      { start: 6, end: 13 },
    ]);
    writeRemote("no-regions@lang-cs", undefined);

    const prepare = async (sourceBackend: string, reason?: string, includingHumanWork = false) => {
      try {
        return await startWorkspace({
          catalogId: CATALOG_ID,
          audioHash: AUDIO_HASH,
          transcriptsPath,
          userId: null,
          sourceBackend,
          replaceExisting: reason ? { reason, includingHumanWork } : null,
        });
      } catch (error) {
        return (error as { code?: string }).code ?? String(error);
      }
    };
    const liveId = async () =>
      (await prisma.transcriptWorkspace.findFirst({ where: { audioHash: AUDIO_HASH, status: "ACTIVE" } }))?.id;

    check("a live workspace refuses a named source without a reason to archive it",
      (await prepare(REMOTE_BACKEND)) === "WORKSPACE_EXISTS");
    check(
      "a source without VAD regions is refused before anything is archived",
      (await prepare("gemini-transcribe/no-regions@lang-cs", "switching source")) === "SOURCE_UNSUITABLE" &&
        (await liveId()) === restarted.id
    );
    check(
      "a missing source is refused before anything is archived",
      (await prepare("gemini-transcribe/absent@lang-cs", "switching source")) === "SOURCE_MISSING" &&
        (await liveId()) === restarted.id
    );

    // The live workspace holds decisions and text by people. Replacing it has
    // to be asked for explicitly, so a batch run twice cannot archive work.
    const workspaceDirCount = () =>
      fs
        .readdirSync(path.join(correctionsDir, `corrections_${CATALOG_ID}`), { withFileTypes: true })
        .filter((entry) => entry.isDirectory()).length;
    const dirsBeforeRefusal = workspaceDirCount();
    check(
      "a workspace that holds human work refuses a replacement with only a reason",
      (await prepare(REMOTE_BACKEND, "switching source")) === "WORKSPACE_HAS_WORK" &&
        (await liveId()) === restarted.id
    );
    check("the refused replacement leaves no workspace files behind", workspaceDirCount() === dirsBeforeRefusal);

    const prepared = await prepare(REMOTE_BACKEND, "switching source", true);
    if (typeof prepared === "string") {
      check("a job prepares a workspace from a named source", false, prepared);
    } else {
      check("a job prepares a workspace from a named source", prepared.sourceBackend === REMOTE_BACKEND, prepared);
      const replaced = await prisma.transcriptWorkspace.findUniqueOrThrow({ where: { id: restarted.id } });
      check(
        "the workspace it replaces is archived with the reason and no person",
        replaced.status === "ARCHIVED" && replaced.archiveReason === "switching source" && replaced.archivedById === null,
        replaced
      );
      const stored = await prisma.transcriptWorkspace.findUniqueOrThrow({ where: { id: prepared.id } });
      check(
        "it records no starter and the same span cut as a decoded source",
        stored.startedById === null &&
          stored.segmentationVersion === SEGMENTATION_VERSION &&
          stored.sourceChunkCount === 1,
        stored
      );
      const spans = (await listSpans(prepared.id)).spans;
      check(
        "words are placed by their start into the same two spans",
        spans.length === 2 && spans[0].text === "Dobrý den všichni." && spans[1].text === "Vítejte na besedě.",
        spans.map((span) => span.text)
      );
      check(
        "a word stretched across the pause is stored ending with its speech region",
        spans[0].machineWords[2]?.end === 5 && spans[0].endSeconds === 5 && spans[1].startSeconds === 6,
        spans[0].machineWords
      );
      check("without a reason the same source is refused a second time",
        (await prepare(REMOTE_BACKEND)) === "WORKSPACE_EXISTS" && (await liveId()) === prepared.id);
      const again = await prepare(REMOTE_BACKEND, "prepared again");
      const firstRound = await prisma.transcriptWorkspace.findUniqueOrThrow({ where: { id: prepared.id } });
      check(
        "with a reason the same source is prepared again and the earlier workspace archived",
        typeof again !== "string" &&
          again.id !== prepared.id &&
          firstRound.status === "ARCHIVED" &&
          firstRound.archiveReason === "prepared again" &&
          (await liveId()) === again.id,
        again
      );
      const current = typeof again === "string" ? prepared : again;

      const manifestStatus = (workspaceId: string) =>
        JSON.parse(
          fs.readFileSync(
            path.join(correctionsDir, `corrections_${CATALOG_ID}`, workspaceId, "workspace.json"),
            "utf8"
          )
        ).status as string;
      check(
        "the manifests follow: the replaced ones archived, the new one active",
        manifestStatus(restarted.id) === "archived" &&
          manifestStatus(prepared.id) === "archived" &&
          manifestStatus(current.id) === "active"
      );

      // Two identical calls at once: the archive and the new workspace are one
      // transaction under the old workspace's lock, so one of them wins and
      // the other neither archives the winner's workspace nor leaves files.
      const workspaceDirs = () =>
        fs
          .readdirSync(path.join(correctionsDir, `corrections_${CATALOG_ID}`), { withFileTypes: true })
          .filter(
            (entry) =>
              entry.isDirectory() &&
              fs.existsSync(path.join(entry.parentPath, entry.name, "workspace.json"))
          ).length;
      const dirsBefore = workspaceDirs();
      const racers = await Promise.all([
        prepare(restarted.sourceBackend, "switching back"),
        prepare(restarted.sourceBackend, "switching back"),
      ]);
      const winners = racers.filter((result) => typeof result !== "string");
      const live = await prisma.transcriptWorkspace.findMany({
        where: { audioHash: AUDIO_HASH, status: "ACTIVE" },
        select: { id: true, sourceBackend: true },
      });
      const previous = await prisma.transcriptWorkspace.findUniqueOrThrow({ where: { id: current.id } });
      check(
        "of two simultaneous replacements exactly one wins",
        winners.length === 1 &&
          typeof winners[0] !== "string" &&
          live.length === 1 &&
          live[0].id === winners[0].id &&
          live[0].sourceBackend === restarted.sourceBackend &&
          previous.status === "ARCHIVED",
        racers.map((result) => (typeof result === "string" ? result : result.id))
      );
      check(
        "the losing call leaves no workspace files behind",
        workspaceDirs() === dirsBefore + 1,
        { before: dirsBefore, after: workspaceDirs() }
      );
    }
  }

  console.log(`\ncorrections root: ${correctionsDir}`);
  console.log(failures.length === 0 ? "\nALL CHECKS PASSED" : `\n${failures.length} CHECK(S) FAILED`);

  // Leave the database as the run found it; the corrections tree is printed
  // above so the Python side can be checked against it. Events and locations
  // restrict deletion of their catalog, so they go first. A cleanup failure
  // must not change what the run reported.
  try {
    // ADR 0012 makes correction rows restrict deletion of their catalog and
    // workspace, so a deliberate cleanup removes them child first.
    await prisma.$transaction(async (tx) => {
      const workspaces = { workspace: { workflowGroupId: CATALOG_ID } };
      await tx.transcriptWorkspace.updateMany({
        where: { workflowGroupId: CATALOG_ID },
        data: { readerPublicationId: null, searchPublicationId: null },
      });
      await tx.transcriptPublicationSpan.deleteMany({ where: { publication: workspaces } });
      await tx.transcriptPublication.deleteMany({ where: workspaces });
      await tx.transcriptSpanFlagEvent.deleteMany({ where: workspaces });
      await tx.transcriptGapMarkEvent.deleteMany({ where: workspaces });
      await tx.transcriptSpanComment.deleteMany({ where: workspaces });
      await tx.transcriptSpanDecision.deleteMany({ where: workspaces });
      await tx.transcriptSpan.updateMany({ where: workspaces, data: { currentRevisionId: null } });
      await tx.transcriptSpanRevision.deleteMany({ where: workspaces });
      await tx.transcriptSpan.deleteMany({ where: workspaces });
      await tx.transcriptWorkspace.deleteMany({ where: { workflowGroupId: CATALOG_ID } });
      await tx.transcriptGuideRevision.deleteMany({ where: { workflowGroupId: CATALOG_ID } });
      await tx.transcriptContributorConsent.deleteMany({ where: { actorKey: { in: [alice.id, bob.id] } } });
    });
    await prisma.catalogEvent.deleteMany({
      where: { workflowGroupId: CATALOG_ID },
    });
    await prisma.location.deleteMany({
      where: { workflowGroupId: CATALOG_ID },
    });
    await prisma.workflowGroup.delete({ where: { id: CATALOG_ID } });
    await prisma.user.deleteMany({ where: { id: { in: [alice.id, bob.id] } } });
    await prisma.transcriptSpanDecision.deleteMany({
      where: { actorKey: bob.id },
    });
  } catch (error) {
    console.warn("cleanup failed, leaving fixture rows behind:", error);
  }

  await prisma.$disconnect();
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
