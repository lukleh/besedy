import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { Prisma, type TranscriptPublicationStatus } from "@/generated/prisma/client";
import prisma from "@/lib/db";
import { CorrectionError } from "@/lib/correction/errors";
import { isCorrectionEligibleRecording } from "@/lib/correction/eligibility";
import { readMachineSource, resolveConfiguredDefaultBackend } from "@/lib/correction/source";
import {
  readJsonFile,
  resolveWorkspaceDir,
  resolveWorkspaceManifestPath,
  resolveWorkspaceSourcePath,
  WORKSPACE_MANIFEST_SCHEMA_VERSION,
  writeFileAtomic,
  writeWorkspaceManifest,
  type CorrectionWorkspaceManifest,
} from "@/lib/correction/storage";
import { requireContributorConsent } from "@/lib/correction/consent";
import { loadSpanFlags, type SpanFlag } from "@/lib/correction/flag-service";
import { getActiveGuideRevisionId } from "@/lib/correction/guide";
import {
  SEGMENTATION_PARAMS,
  SegmentationError,
  segmentTranscript,
  type Segmentation,
} from "@/lib/correction/segmentation";
import { END_SLACK_SAMPLES, computeGaps } from "@/lib/correction/gaps";
import { identifyStagedAudio, readStagedAudioSampleCount } from "@/lib/correction/staged-audio";
import { fingerprintContent, hashSpanText } from "@/lib/correction/text";
import type { SpanState } from "@/lib/correction/span-state";
import {
  loadSpanSummaries,
  type MachineWordView,
  type SpanSummaryRow,
} from "@/lib/correction/span-summaries";
import {
  findNextSpan,
  loadWorkspaceAggregates,
  type SpanPosition,
  type WorkspaceAggregate,
} from "@/lib/correction/span-queries";
import {
  eligibilityOfAggregate,
  type PublicationEligibility,
} from "@/lib/correction/publication-eligibility";
import { lockWorkspace } from "@/lib/correction/workspace-lock";

export interface WorkspaceSummary {
  id: string;
  catalogId: string;
  audioHash: string;
  sourceBackend: string;
  sourceFingerprint: string;
  spanCount: number;
  spanDurationSeconds: number;
  status: "ACTIVE" | "ARCHIVED";
  publicationId: string | null;
  canUnpublish: boolean;
  unpublishPending: boolean;
  lockedByPublicationId: string | null;
  startedById: string | null;
  createdAt: Date;
}

export interface SpanView {
  id: string;
  /** ADR 0018: a segment, or a gap between segments */
  kind: "SEGMENT" | "GAP";
  ordinal: number;
  startSeconds: number;
  endSeconds: number;
  originalText: string;
  text: string;
  revisionId: string;
  isEdited: boolean;
  state: SpanState;
  approverIds: string[];
  disapproverIds: string[];
  commentCount: number;
  lastEditedById: string | null;
  lastEditedAt: Date | null;
  /** Speech regions in samples (ADR 0012) */
  speechRegions: number[][];
  /** Current flags on the span's audio */
  flags: SpanFlag[];
  /** Machine words with their times, for following the audio */
  machineWords: MachineWordView[];
}

export interface CorrectionProgress {
  spanCount: number;
  totalDurationSeconds: number;
  /** Duration covered by spans somebody has taken a position on */
  reviewedOnceDurationSeconds: number;
  /** Duration covered by done spans */
  fullyApprovedDurationSeconds: number;
  doneSpanCount: number;
  blockedSpanCount: number;
}

function toSummary(workspace: {
  id: string;
  workflowGroupId: string;
  audioHash: string;
  sourceBackend: string;
  sourceFingerprint: string;
  spanCount: number;
  spanDurationSeconds: number;
  status: "ACTIVE" | "ARCHIVED";
  readerPublicationId: string | null;
  searchPublicationId: string | null;
  searchWithdrawalId: string | null;
  startedById: string | null;
  createdAt: Date;
  publications?: { id: string }[];
}): WorkspaceSummary {
  return {
    id: workspace.id,
    catalogId: workspace.workflowGroupId,
    audioHash: workspace.audioHash,
    sourceBackend: workspace.sourceBackend,
    sourceFingerprint: workspace.sourceFingerprint,
    spanCount: workspace.spanCount,
    spanDurationSeconds: workspace.spanDurationSeconds,
    status: workspace.status,
    publicationId: workspace.readerPublicationId,
    canUnpublish: !!(workspace.readerPublicationId || workspace.searchPublicationId || workspace.searchWithdrawalId),
    unpublishPending: !!workspace.searchWithdrawalId,
    lockedByPublicationId: workspace.publications?.[0]?.id ?? null,
    startedById: workspace.startedById,
    createdAt: workspace.createdAt,
  };
}

const IN_FLIGHT_STATUSES: TranscriptPublicationStatus[] = ["PENDING", "ACTIVATING", "ROLLING_BACK"];

const WORKSPACE_SELECT = {
  id: true,
  workflowGroupId: true,
  audioHash: true,
  sourceBackend: true,
  sourceFingerprint: true,
  spanCount: true,
  spanDurationSeconds: true,
  status: true,
  readerPublicationId: true,
  searchPublicationId: true,
  searchWithdrawalId: true,
  startedById: true,
  createdAt: true,
  publications: {
    where: { status: { in: IN_FLIGHT_STATUSES } },
    select: { id: true },
    take: 1,
  },
} satisfies Prisma.TranscriptWorkspaceSelect;

/** The live workspace for a recording, or null when correction never started. */
export async function findActiveWorkspace(catalogId: string, audioHash: string): Promise<WorkspaceSummary | null> {
  const workspace = await prisma.transcriptWorkspace.findFirst({
    where: { workflowGroupId: catalogId, audioHash, status: "ACTIVE" },
    select: WORKSPACE_SELECT,
  });

  return workspace ? toSummary(workspace) : null;
}

export async function requireActiveWorkspace(catalogId: string, audioHash: string): Promise<WorkspaceSummary> {
  const workspace = await findActiveWorkspace(catalogId, audioHash);
  if (!workspace) {
    throw new CorrectionError("NO_WORKSPACE", "Correction has not been started for this recording");
  }
  return workspace;
}

export interface StartWorkspaceInput {
  catalogId: string;
  audioHash: string;
  transcriptsPath: string;
  /** The person starting it, or null when a host job prepares the workspace */
  userId: string | null;
  /** Guards against starting a different source than the one that was offered */
  expectedBackend?: string | null;
  /** Start from this backend's transcript rather than the default one */
  sourceBackend?: string | null;
  /**
   * Archive the live workspace to make room, whatever it was built on: another
   * source, or the same one prepared again after the source or the span rule
   * changed. Without it an existing workspace refuses the start, as always.
   * A workspace that holds anything a person did is replaced only with
   * `includingHumanWork`, so a repeated batch cannot archive work by mistake.
   */
  replaceExisting?: { reason: string; includingHumanWork?: boolean } | null;
}

/**
 * Freeze one machine transcript and import its decoded chunks as spans.
 *
 * Rows are created eagerly rather than on first edit: an unstarted recording
 * then costs nothing, and a started one is completely independent of later
 * retranscription, backend-priority changes or source-file replacement.
 *
 * ADR 0012 makes the import the moment the correction data contract is fixed:
 * spans are cut from the chunks the model decoded, the staged audio their times
 * refer to is fingerprinted, and nothing starts without the starter's consent
 * and a catalog guide revision every machine revision can point at.
 */
export async function startWorkspace(input: StartWorkspaceInput): Promise<WorkspaceSummary> {
  const { catalogId, audioHash, transcriptsPath, userId } = input;

  // A job contributes no text of its own: the spans it imports are machine
  // revisions without an author. A person agrees to the terms first.
  if (userId !== null) await requireContributorConsent(prisma, userId);

  if (!(await isCorrectionEligibleRecording(catalogId, audioHash))) {
    throw new CorrectionError("NOT_ELIGIBLE", "Only the primary recording of an event can be corrected");
  }

  const guideRevisionId = await getActiveGuideRevisionId(catalogId);
  if (!guideRevisionId) {
    throw new CorrectionError(
      "GUIDE_MISSING",
      "Save this catalog's correction guide before starting correction, so every revision records the guide it followed"
    );
  }

  const existing = await prisma.transcriptWorkspace.findFirst({
    where: { workflowGroupId: catalogId, audioHash, status: "ACTIVE" },
    select: { id: true },
  });
  if (existing && !input.replaceExisting) {
    throw new CorrectionError("WORKSPACE_EXISTS", "Correction has already been started for this recording");
  }
  const replaced =
    existing && input.replaceExisting
      ? {
          id: existing.id,
          reason: input.replaceExisting.reason.trim(),
          keepHumanWork: !input.replaceExisting.includingHumanWork,
        }
      : null;
  if (replaced && !replaced.reason) {
    throw new CorrectionError("EMPTY_TEXT", "Archiving a workspace needs a reason, because nothing else records why");
  }

  const backend = input.sourceBackend ?? (await resolveConfiguredDefaultBackend(transcriptsPath, audioHash));
  if (!backend) {
    throw new CorrectionError("SOURCE_MISSING", "This recording has no machine transcript to correct");
  }
  if (!input.sourceBackend && input.expectedBackend && input.expectedBackend !== backend) {
    throw new CorrectionError(
      "REVISION_CONFLICT",
      `The default machine transcript is now ${backend}, not ${input.expectedBackend}`,
      { backend }
    );
  }

  const source = await readMachineSource(transcriptsPath, audioHash, backend);
  const sourceFingerprint = fingerprintContent(source.content);

  let segmentation: Segmentation;
  try {
    segmentation = segmentTranscript(source.data);
  } catch (error) {
    if (error instanceof SegmentationError) {
      throw new CorrectionError(
        "SOURCE_UNSUITABLE",
        `This machine transcript cannot be cut into correction spans: ${error.message}`,
        { reason: error.code }
      );
    }
    throw error;
  }
  const stagedAudio = await identifyStagedAudio(source.data.meta, audioHash);
  // The gap after the last segment ends where the audio does, so the pieces
  // cannot be built without the audio's length.
  const totalSamples = await readStagedAudioSampleCount(stagedAudio.path);
  if (totalSamples === null) {
    throw new CorrectionError("STAGED_AUDIO_MISMATCH", "The staged audio for this recording is not a PCM WAV file");
  }

  const workspaceId = randomUUID();
  const spans = buildSpanRows(segmentation, totalSamples);
  const spanDurationSeconds = spans.reduce(
    (total, span) => total + (span.endSample - span.startSample) / SEGMENTATION_PARAMS.sampleRate,
    0
  );

  // The immutable copy lands first: a workspace whose frozen source is missing
  // would be unrecoverable, while an orphan file is merely rubbish. The
  // manifest follows as `starting`, so its staged audio is protected before
  // any row exists, and becomes `active` once the rows are committed. A crash
  // before the commit leaves an orphan manifest the nightly integrity check
  // reports; one after it is finished by the next lock of the workspace.
  await writeFileAtomic(resolveWorkspaceSourcePath(catalogId, workspaceId), source.content);
  const writeManifest = (status: "starting" | "active") =>
    writeWorkspaceManifest({
      schema_version: WORKSPACE_MANIFEST_SCHEMA_VERSION,
      workflow_group_id: catalogId,
      audio_hash: audioHash,
      workspace_id: workspaceId,
      status,
      segmentation_version: segmentation.version,
      staged_audio: stagedAudio,
      updated_at: new Date().toISOString(),
    });
  await writeManifest("starting");

  try {
    await prisma.$transaction(
      async (tx) => {
        // The workspace this one replaces is archived in the same transaction
        // that creates it, under its lock: either both happen or neither, and
        // a second caller finds it archived instead of archiving the new one.
        if (replaced) {
          await archiveLockedWorkspace(tx, replaced.id, {
            userId,
            reason: replaced.reason,
            keepHumanWork: replaced.keepHumanWork,
          });
        }

        await tx.transcriptWorkspace.create({
          data: {
            id: workspaceId,
            workflowGroupId: catalogId,
            audioHash,
            sourceBackend: backend,
            sourceFingerprint,
            spanCount: spans.length,
            spanDurationSeconds,
            startedById: userId,
            segmentationVersion: segmentation.version,
            segmentationParams: { ...SEGMENTATION_PARAMS },
            sourceChunkCount: segmentation.chunkCount,
            stagedAudioPath: stagedAudio.path,
            stagedAudioSize: BigInt(stagedAudio.size),
            stagedAudioSha256: stagedAudio.sha256,
          },
        });

        await tx.transcriptSpan.createMany({
          data: spans.map((span) => ({
            id: span.id,
            workspaceId,
            kind: span.kind,
            ordinal: span.ordinal,
            startSeconds: span.startSample / SEGMENTATION_PARAMS.sampleRate,
            endSeconds: span.endSample / SEGMENTATION_PARAMS.sampleRate,
            originalText: span.text,
            originalTextHash: span.textHash,
            chunkOrdinal: span.chunk,
            firstRegionIndex: span.firstRegion,
            lastRegionIndex: span.lastRegion,
            startSample: span.startSample,
            endSample: span.endSample,
            speechRegions: span.speechRegions,
            machineWords: span.machineWords as Prisma.InputJsonValue,
          })),
        });

        await tx.transcriptSpanRevision.createMany({
          data: spans.map((span) => ({
            id: span.revisionId,
            workspaceId,
            spanId: span.id,
            text: span.text,
            textHash: span.textHash,
            authorId: null,
            origin: "MACHINE" as const,
            guideRevisionId,
          })),
        });

        // The span and its first revision reference each other, so the pointer
        // is set once both rows exist, in one statement rather than per span.
        await tx.$executeRaw`
          UPDATE "transcript_span" AS s
          SET "current_revision_id" = r."id"
          FROM "transcript_span_revision" AS r
          WHERE r."span_id" = s."id"
            AND r."previous_revision_id" IS NULL
            AND s."workspace_id" = ${workspaceId}::uuid
        `;
      },
      { maxWait: 10_000, timeout: 60_000 }
    );
  } catch (error) {
    await fs.rm(resolveWorkspaceDir(catalogId, workspaceId), {
      recursive: true,
      force: true,
    });
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new CorrectionError("WORKSPACE_EXISTS", "Correction has already been started for this recording");
    }
    throw error;
  }

  await writeManifest("active");
  if (replaced) await markManifestArchived(catalogId, replaced.id);

  return requireActiveWorkspace(catalogId, audioHash);
}

interface ImportedSpan {
  id: string;
  revisionId: string;
  kind: "SEGMENT" | "GAP";
  ordinal: number;
  /** A gap belongs to no chunk and has no speech regions */
  chunk: number | null;
  firstRegion: number | null;
  lastRegion: number | null;
  startSample: number;
  endSample: number;
  speechRegions: number[][];
  machineWords: Record<string, unknown>[];
  text: string;
  textHash: string;
}

/**
 * One row per piece of the check, in the order of the recording: the
 * segmented spans, and a gap wherever at least MIN_GAP_SECONDS lie between
 * them, before the first or after the last (ADR 0018). A piece without
 * machine text, a gap or a segment the model wrote nothing for, is imported
 * like any other: two approvals confirm that nothing belongs there, or a
 * corrector writes what the model left out.
 */
export function buildSpanRows(segmentation: Segmentation, totalSamples: number): ImportedSpan[] {
  // The VAD pads its last window, so the last segment may end a fraction of
  // a second after the audio does. Anything further is a source whose
  // regions are not this audio's, and would also put gaps beyond its end.
  const lastEnd = Math.max(0, ...segmentation.spans.map((span) => span.endSample));
  if (lastEnd > totalSamples + END_SLACK_SAMPLES) {
    throw new CorrectionError(
      "STAGED_AUDIO_MISMATCH",
      `The machine transcript's speech ends ${((lastEnd - totalSamples) / SEGMENTATION_PARAMS.sampleRate).toFixed(1)} s after the staged audio does`
    );
  }
  const emptyHash = hashSpanText("");
  const pieces: Omit<ImportedSpan, "ordinal">[] = [
    ...segmentation.spans.map((span) => ({
      id: randomUUID(),
      revisionId: randomUUID(),
      kind: "SEGMENT" as const,
      chunk: span.chunk,
      firstRegion: span.firstRegion,
      lastRegion: span.lastRegion,
      startSample: span.startSample,
      endSample: span.endSample,
      speechRegions: span.regions.map((region) => [region.start, region.end]),
      machineWords: span.words,
      text: span.text,
      textHash: hashSpanText(span.text),
    })),
    ...computeGaps(segmentation.spans, totalSamples).map((gap) => ({
      id: randomUUID(),
      revisionId: randomUUID(),
      kind: "GAP" as const,
      chunk: null,
      firstRegion: null,
      lastRegion: null,
      startSample: gap.startSample,
      endSample: gap.endSample,
      speechRegions: [],
      machineWords: [],
      text: "",
      textHash: emptyHash,
    })),
  ];
  // A gap starts where a segment ends, so start samples never tie.
  pieces.sort((a, b) => a.startSample - b.startSample);
  return pieces.map((piece, ordinal) => ({ ...piece, ordinal }));
}

export interface SpanPage {
  spans: SpanView[];
  total: number;
}

/**
 * Spans with their derived state.
 *
 * Only decisions bound to each span's current revision count, so a
 * superseded approval cannot leak into the state.
 */
export async function listSpans(
  workspaceId: string,
  options: { offset?: number; limit?: number } = {}
): Promise<SpanPage> {
  const [total, spans] = await Promise.all([
    prisma.transcriptSpan.count({ where: { workspaceId } }),
    loadSpanSummaries(workspaceId, { offset: options.offset, limit: options.limit }),
  ]);

  const commentCounts =
    spans.length === 0
      ? []
      : await prisma.transcriptSpanComment.groupBy({
          by: ["spanId"],
          where: { spanId: { in: spans.map((span) => span.id) } },
          _count: { _all: true },
        });
  const commentCountBySpan = new Map(commentCounts.map((row) => [row.spanId, row._count._all]));
  const flagsBySpan = await loadSpanFlags(spans.map((span) => span.id));

  return {
    total,
    spans: spans.map((span) =>
      toSpanView(span, commentCountBySpan.get(span.id) ?? 0, flagsBySpan.get(span.id) ?? [])
    ),
  };
}

/**
 * Where the page holding a span starts when the list is paged by `limit`, or
 * null when the span is not in this workspace. The position is counted in
 * the list's own order rather than read from the ordinal, so the offset
 * always names the page `listSpans` returns with that span on it.
 */
export async function locateSpanPage(
  workspaceId: string,
  spanId: string,
  limit: number
): Promise<number | null> {
  const span = await prisma.transcriptSpan.findFirst({
    where: { id: spanId, workspaceId },
    select: { ordinal: true },
  });
  if (!span) return null;
  const before = await prisma.transcriptSpan.count({
    where: { workspaceId, ordinal: { lt: span.ordinal } },
  });
  return Math.floor(before / limit) * limit;
}

function toSpanView(span: SpanSummaryRow, commentCount: number, flags: SpanFlag[]): SpanView {
  const revision = span.currentRevision;
  return {
    id: span.id,
    kind: span.kind,
    ordinal: span.ordinal,
    startSeconds: span.startSeconds,
    endSeconds: span.endSeconds,
    originalText: span.originalText,
    text: revision?.text ?? span.originalText,
    revisionId: revision?.id ?? "",
    isEdited: revision?.previousRevisionId != null,
    state: span.summary.state,
    approverIds: span.summary.approverIds,
    disapproverIds: span.summary.disapproverIds,
    commentCount,
    lastEditedById: revision?.actorKey ?? null,
    lastEditedAt: revision?.actorKey ? revision.createdAt : null,
    speechRegions: span.speechRegions,
    flags,
    machineWords: span.machineWords,
  };
}

/**
 * Duration-weighted progress.
 *
 * Machine segments vary from a word to a paragraph, so counting them would
 * describe the work badly; the reader panel and the publication check both
 * reason in seconds of audio. "Reviewed" means somebody has taken a position,
 * which is every state but not reviewed.
 */
export function progressOfAggregate(aggregate: WorkspaceAggregate | undefined): CorrectionProgress {
  if (!aggregate) {
    return {
      spanCount: 0,
      totalDurationSeconds: 0,
      reviewedOnceDurationSeconds: 0,
      fullyApprovedDurationSeconds: 0,
      doneSpanCount: 0,
      blockedSpanCount: 0,
    };
  }

  return {
    spanCount: aggregate.spanCount,
    totalDurationSeconds: aggregate.totalSeconds,
    reviewedOnceDurationSeconds: aggregate.totalSeconds - aggregate.seconds.not_reviewed,
    fullyApprovedDurationSeconds: aggregate.seconds.done,
    doneSpanCount: aggregate.counts.done,
    blockedSpanCount: aggregate.counts.needs_attention,
  };
}

export async function computeProgress(workspaceId: string): Promise<CorrectionProgress> {
  const aggregates = await loadWorkspaceAggregates([workspaceId], null);
  return progressOfAggregate(aggregates.get(workspaceId));
}

export interface ArchiveWorkspaceInput {
  catalogId: string;
  audioHash: string;
  /** The administrator archiving it, or null for a host job */
  userId: string | null;
  reason: string;
}

/**
 * Abandon a workspace so a new one can be started over the right source.
 *
 * There is no restart or rebase: corrections are not relocated onto new
 * machine segments, and nothing is deleted. The row stays for audit, and the
 * partial unique index permits exactly one live workspace per recording, so
 * archiving is what makes room for the replacement.
 *
 * A workspace whose corrections are still the transcript somebody reads or
 * searches cannot be archived, because doing so would silently take that
 * transcript away. Unpublish and withdraw it from search first; those are
 * deliberate acts of their own.
 */
export async function archiveWorkspace(input: ArchiveWorkspaceInput): Promise<WorkspaceSummary> {
  const reason = input.reason.trim();
  if (!reason) {
    throw new CorrectionError("EMPTY_TEXT", "Archiving a workspace needs a reason, because nothing else records why");
  }

  const existing = await prisma.transcriptWorkspace.findFirst({
    where: {
      workflowGroupId: input.catalogId,
      audioHash: input.audioHash,
      status: "ACTIVE",
    },
    select: { id: true },
  });

  if (!existing) {
    throw new CorrectionError("NO_WORKSPACE", "Correction has not been started for this recording");
  }

  const archived = await prisma.$transaction((tx) =>
    archiveLockedWorkspace(tx, existing.id, { userId: input.userId, reason })
  );
  await markManifestArchived(input.catalogId, existing.id);

  return toSummary(archived);
}

/**
 * Archive one workspace inside the caller's transaction, under its lock. The
 * caller marks the manifest once the transaction has committed.
 */
async function archiveLockedWorkspace(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  by: { userId: string | null; reason: string; keepHumanWork?: boolean }
) {
  await lockWorkspace(tx, workspaceId);

  if (by.keepHumanWork) {
    const work = {
      revisions: await tx.transcriptSpanRevision.count({
        where: { workspaceId, origin: { not: "MACHINE" } },
      }),
      decisions: await tx.transcriptSpanDecision.count({ where: { workspaceId } }),
      comments: await tx.transcriptSpanComment.count({ where: { workspaceId } }),
      flags: await tx.transcriptSpanFlagEvent.count({ where: { workspaceId } }),
      // Marks made before gaps were pieces (ADR 0018), until the cutover has
      // carried them over and the table is dropped.
      gapMarks: await tx.transcriptGapMarkEvent.count({ where: { workspaceId } }),
    };
    if (Object.values(work).some((count) => count > 0)) {
      throw new CorrectionError(
        "WORKSPACE_HAS_WORK",
        "This workspace holds work by people; replacing it has to be asked for explicitly",
        work
      );
    }
  }

  const workspace = await tx.transcriptWorkspace.findUniqueOrThrow({
    where: { id: workspaceId },
    select: WORKSPACE_SELECT,
  });

  // Looked up before the transaction, so a second caller archiving at the
  // same moment must not overwrite the first one's reason and name.
  if (workspace.status !== "ACTIVE") {
    throw new CorrectionError("WORKSPACE_ARCHIVED", "This correction workspace has already been archived");
  }
  if (workspace.publications.length > 0) {
    throw new CorrectionError(
      "WORKSPACE_LOCKED",
      "A publication is in progress; it has to finish or be rolled back first",
      { publicationId: workspace.publications[0].id }
    );
  }
  if (workspace.searchWithdrawalId) {
    throw new CorrectionError(
      "WORKSPACE_LOCKED",
      "Withdrawal from search must finish before this workspace can be archived"
    );
  }
  if (workspace.readerPublicationId || workspace.searchPublicationId) {
    throw new CorrectionError(
      "PUBLICATION_ACTIVE",
      "This workspace still backs a published transcript; unpublish it first"
    );
  }

  return tx.transcriptWorkspace.update({
    where: { id: workspaceId },
    data: {
      status: "ARCHIVED",
      archivedAt: new Date(),
      archivedById: by.userId,
      archiveReason: by.reason,
    },
    select: WORKSPACE_SELECT,
  });
}

/**
 * After the commit: if this write fails, the staged audio stays protected,
 * which is the safe direction. Workspaces from before ADR 0012 have none.
 */
async function markManifestArchived(catalogId: string, workspaceId: string): Promise<void> {
  const manifest = await readJsonFile<CorrectionWorkspaceManifest>(
    resolveWorkspaceManifestPath(catalogId, workspaceId)
  );
  if (manifest) {
    await writeWorkspaceManifest({ ...manifest, status: "archived", updated_at: new Date().toISOString() });
  }
}

export type ResumePosition = SpanPosition;

/** Where this person should pick the work up; see `findNextSpan`. */
export async function findResumePosition(
  workspaceId: string,
  actorKey: string
): Promise<ResumePosition | null> {
  return findNextSpan(workspaceId, actorKey);
}

export interface WorkspaceSummaryForActor {
  progress: CorrectionProgress;
  resume: ResumePosition | null;
  publication: PublicationEligibility;
}

/**
 * Progress, where to resume, and whether the transcript can be published.
 * The correction page asks for all three on every load and after every
 * command; the counts come from one aggregate over the reduced span states.
 */
export async function summarizeWorkspace(
  workspaceId: string,
  actorKey: string
): Promise<WorkspaceSummaryForActor> {
  const [aggregates, resume] = await Promise.all([
    loadWorkspaceAggregates([workspaceId], actorKey),
    findNextSpan(workspaceId, actorKey),
  ]);
  const aggregate = aggregates.get(workspaceId);
  return {
    progress: progressOfAggregate(aggregate),
    resume,
    publication: eligibilityOfAggregate(aggregate),
  };
}
