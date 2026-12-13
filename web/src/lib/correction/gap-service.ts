import { Prisma, type TranscriptGapMarkKind } from "@/generated/prisma/client";
import prisma from "@/lib/db";
import { loadActorNames } from "@/lib/correction/actor-names";
import { requireContributorConsent } from "@/lib/correction/consent";
import { CorrectionError } from "@/lib/correction/errors";
import { computeGaps, samplesToSeconds, type GapBounds } from "@/lib/correction/gaps";
import { readStagedAudioSampleCount } from "@/lib/correction/staged-audio";
import { SHORT_WRITE_TRANSACTION, lockWorkspace } from "@/lib/correction/workspace-lock";

/**
 * Marks on the stretches no span covers (ADR 0017). A person who listened to
 * one says either that it rightly has no text (a break, chatter, music) or
 * that the transcript left speech out there. One shared mark per stretch: the
 * latest event counts, whoever wrote it, and clearing takes it back. The mark
 * changes nothing a publication, search or training export reads.
 */

export interface GapMark {
  kind: TranscriptGapMarkKind;
  actorKey: string;
  markedAt: Date;
}

export interface GapView {
  startSample: number;
  endSample: number;
  startSeconds: number;
  endSeconds: number;
  mark: (GapMark & { name: string | null }) | null;
}

export interface GapMarkCommand {
  workspaceId: string;
  userId: string;
  startSample: number;
  /** The new mark; null clears it */
  kind: TranscriptGapMarkKind | null;
  idempotencyKey?: string | null;
}

type Client = Prisma.TransactionClient | typeof prisma;

interface CurrentMarkRow {
  start_sample: number;
  kind: TranscriptGapMarkKind | null;
  actor_key: string;
  created_at: Date;
}

/** The current mark of each marked stretch, keyed by its start sample. */
async function loadGapMarks(workspaceId: string, client: Client): Promise<Map<number, GapMark>> {
  const rows = await client.$queryRaw<CurrentMarkRow[]>`
    SELECT DISTINCT ON (start_sample) start_sample, kind, actor_key, created_at
    FROM transcript_gap_mark_event
    WHERE workspace_id = ${workspaceId}::uuid
    ORDER BY start_sample, sequence DESC
  `;
  const marks = new Map<number, GapMark>();
  for (const row of rows) {
    if (row.kind === null) continue;
    marks.set(row.start_sample, { kind: row.kind, actorKey: row.actor_key, markedAt: row.created_at });
  }
  return marks;
}

async function computeWorkspaceGaps(
  workspaceId: string,
  stagedAudioPath: string,
  client: Client
): Promise<GapBounds[]> {
  const spans = await client.transcriptSpan.findMany({
    where: { workspaceId },
    orderBy: { ordinal: "asc" },
    select: { startSample: true, endSample: true },
  });
  return computeGaps(spans, await readStagedAudioSampleCount(stagedAudioPath));
}

/** Every stretch of the workspace with its current mark. */
export async function listGaps(workspaceId: string): Promise<GapView[]> {
  const workspace = await prisma.transcriptWorkspace.findUniqueOrThrow({
    where: { id: workspaceId },
    select: { stagedAudioPath: true },
  });
  const gaps = await computeWorkspaceGaps(workspaceId, workspace.stagedAudioPath, prisma);
  const marks = await loadGapMarks(workspaceId, prisma);
  const names = await loadActorNames([...marks.values()].map((mark) => mark.actorKey));
  return gaps.map((gap) => {
    const mark = marks.get(gap.startSample);
    return {
      ...gap,
      startSeconds: samplesToSeconds(gap.startSample),
      endSeconds: samplesToSeconds(gap.endSample),
      mark: mark ? { ...mark, name: names.get(mark.actorKey) ?? null } : null,
    };
  });
}

export interface GapMarkResult {
  startSample: number;
  mark: GapMark | null;
  /** The key had already recorded this mark; nothing was written. */
  replayed: boolean;
  /** This request wrote an event; false for a replay or a no-op. */
  changed: boolean;
}

/**
 * Mark, re-mark or clear one stretch. A mark the stretch already has, or a
 * clear of an unmarked stretch, records nothing. A retried request with the
 * same key replays.
 */
export async function recordGapMark(command: GapMarkCommand): Promise<GapMarkResult> {
  // Read before the transaction: the file is not part of it, and the lock
  // should not wait on the disk.
  const staged = await prisma.transcriptWorkspace.findUniqueOrThrow({
    where: { id: command.workspaceId },
    select: { stagedAudioPath: true },
  });
  const totalSamples = await readStagedAudioSampleCount(staged.stagedAudioPath);

  return prisma.$transaction(async (tx) => {
    // Like a flag, a mark changes nothing a publication snapshots, so it is
    // accepted while one is in flight; an archived workspace takes none.
    await lockWorkspace(tx, command.workspaceId);
    const current = async () => (await loadGapMarks(command.workspaceId, tx)).get(command.startSample) ?? null;

    if (command.idempotencyKey) {
      const previous = await tx.transcriptGapMarkEvent.findUnique({
        where: {
          workspaceId_actorKey_idempotencyKey: {
            workspaceId: command.workspaceId,
            actorKey: command.userId,
            idempotencyKey: command.idempotencyKey,
          },
        },
        select: { startSample: true, kind: true },
      });
      if (previous) {
        if (previous.startSample !== command.startSample || previous.kind !== command.kind) {
          throw new CorrectionError("IDEMPOTENCY_CONFLICT", "That idempotency key was used for a different mark");
        }
        return { startSample: command.startSample, mark: await current(), replayed: true, changed: false };
      }
    }

    const workspace = await tx.transcriptWorkspace.findUniqueOrThrow({
      where: { id: command.workspaceId },
      select: { status: true },
    });
    if (workspace.status === "ARCHIVED") {
      throw new CorrectionError("WORKSPACE_ARCHIVED", "This correction workspace has been archived");
    }
    await requireContributorConsent(tx, command.userId);

    const spans = await tx.transcriptSpan.findMany({
      where: { workspaceId: command.workspaceId },
      orderBy: { ordinal: "asc" },
      select: { startSample: true, endSample: true },
    });
    const gap = computeGaps(spans, totalSamples).find((candidate) => candidate.startSample === command.startSample);
    if (!gap) {
      throw new CorrectionError("GAP_NOT_FOUND", "No stretch without spans starts there");
    }

    const existing = await current();
    const unchanged = (existing?.kind ?? null) === command.kind;
    if (!unchanged) {
      await tx.transcriptGapMarkEvent.create({
        data: {
          workspaceId: command.workspaceId,
          startSample: gap.startSample,
          endSample: gap.endSample,
          kind: command.kind,
          actorKey: command.userId,
          userId: command.userId,
          idempotencyKey: command.idempotencyKey ?? null,
        },
      });
    }
    return { startSample: command.startSample, mark: await current(), replayed: false, changed: !unchanged };
  }, SHORT_WRITE_TRANSACTION);
}
