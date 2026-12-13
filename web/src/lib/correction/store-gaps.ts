/**
 * One-time cutover for ADR 0018: store the gaps of a check that was started
 * while gaps were computed (ADR 0017), so that every piece of it is a row.
 *
 * Not part of any request path. `scripts/correction-store-gaps.ts` runs it
 * once per live workspace after the migration, and both are removed once no
 * live workspace is left without stored gaps.
 *
 * It is the one place that renumbers `transcript_span.ordinal`. ADR 0012
 * forbids rewriting correction rows; ADR 0018 allows this single rewrite
 * because the ordinal holds no human work: it is the order of the pieces in
 * the recording, which their sample bounds give again at any time. The
 * transaction checks that order before it commits.
 */
import { randomUUID } from "node:crypto";
import prisma from "@/lib/db";
import { CorrectionError } from "@/lib/correction/errors";
import { recordDecision } from "@/lib/correction/decision-service";
import { recordFlag } from "@/lib/correction/flag-service";
import { computeGaps, END_SLACK_SAMPLES, GAP_SAMPLE_RATE } from "@/lib/correction/gaps";
import { IN_FLIGHT_PUBLICATION_STATUSES } from "@/lib/correction/publication-status";
import { hashSpanText } from "@/lib/correction/text";
import { lockWorkspace } from "@/lib/correction/workspace-lock";

/** Above any ordinal a workspace holds, so shifted rows never meet new ones. */
const ORDINAL_SHIFT = 1_000_000;

export interface StoreGapsReport {
  workspaceId: string;
  /** `planned` is what a dry run would store */
  status: "stored" | "planned" | "already_stored" | "no_gaps";
  segments: number;
  gaps: number;
  /** Marks made under ADR 0017, carried over as what they said */
  marks: { approvals: number; flags: number; notCarried: string[] };
}

export async function storeWorkspaceGaps(
  workspaceId: string,
  /** Length of the workspace's staged audio in 16 kHz samples */
  totalSamples: number,
  options: { apply: boolean }
): Promise<StoreGapsReport> {
  const structure = await prisma.$transaction(
    async (tx) => {
      await lockWorkspace(tx, workspaceId);
      // Under the lock, as every writer checks: an archived workspace is not
      // converted, and a publication on its way holds a snapshot of the
      // pieces that must not change underneath it. Run again afterwards.
      const workspace = await tx.transcriptWorkspace.findUnique({
        where: { id: workspaceId },
        select: {
          status: true,
          publications: {
            where: { status: { in: IN_FLIGHT_PUBLICATION_STATUSES } },
            select: { id: true },
            take: 1,
          },
        },
      });
      if (workspace?.status !== "ACTIVE") throw new Error("the workspace is not live");
      if (workspace.publications.length > 0) {
        throw new Error("a publication of the workspace is in progress; run again when it has finished");
      }
      const before = await tx.transcriptSpan.findMany({
        where: { workspaceId },
        orderBy: { ordinal: "asc" },
        select: { id: true, kind: true, startSample: true, endSample: true },
      });
      const segments = before.filter((piece) => piece.kind === "SEGMENT");
      if (segments.length !== before.length) {
        return { status: "already_stored" as const, segments: segments.length, gaps: before.length - segments.length };
      }
      for (let index = 1; index < segments.length; index += 1) {
        if (segments[index].startSample < segments[index - 1].endSample) {
          throw new Error(`segments ${index - 1} and ${index} are not in the order of the recording`);
        }
      }
      const last = segments.at(-1);
      if (last && totalSamples + END_SLACK_SAMPLES < last.endSample) {
        throw new Error(
          `the staged audio (${totalSamples} samples) ends more than a second before the last segment does (${last.endSample})`
        );
      }

      const gaps = computeGaps(segments, totalSamples);
      if (gaps.length === 0) return { status: "no_gaps" as const, segments: segments.length, gaps: 0 };
      if (!options.apply) return { status: "planned" as const, segments: segments.length, gaps: gaps.length };

      const machine = await tx.transcriptSpanRevision.findFirst({
        where: { workspaceId, origin: "MACHINE" },
        select: { guideRevisionId: true },
      });
      if (!machine) throw new Error("the workspace has no machine revision to take its guide from");

      const emptyHash = hashSpanText("");
      const rows = gaps.map((gap, index) => ({
        id: randomUUID(),
        revisionId: randomUUID(),
        ordinal: 2 * ORDINAL_SHIFT + index,
        ...gap,
      }));

      // New ordinals are below ORDINAL_SHIFT and every old or temporary one is
      // at or above it, so no row meets another on the way.
      await tx.$executeRaw`
        UPDATE "transcript_span" SET "ordinal" = "ordinal" + ${ORDINAL_SHIFT}
        WHERE "workspace_id" = ${workspaceId}::uuid
      `;
      await tx.transcriptSpan.createMany({
        data: rows.map((row) => ({
          id: row.id,
          workspaceId,
          kind: "GAP" as const,
          ordinal: row.ordinal,
          startSeconds: row.startSample / GAP_SAMPLE_RATE,
          endSeconds: row.endSample / GAP_SAMPLE_RATE,
          originalText: "",
          originalTextHash: emptyHash,
          startSample: row.startSample,
          endSample: row.endSample,
          speechRegions: [],
          machineWords: [],
        })),
      });
      await tx.transcriptSpanRevision.createMany({
        data: rows.map((row) => ({
          id: row.revisionId,
          workspaceId,
          spanId: row.id,
          text: "",
          textHash: emptyHash,
          authorId: null,
          origin: "MACHINE" as const,
          guideRevisionId: machine.guideRevisionId,
        })),
      });
      await tx.$executeRaw`
        UPDATE "transcript_span" AS s
        SET "current_revision_id" = r."id"
        FROM "transcript_span_revision" AS r
        WHERE r."span_id" = s."id"
          AND s."workspace_id" = ${workspaceId}::uuid
          AND s."kind" = 'GAP'
          AND s."current_revision_id" IS NULL
      `;
      await tx.$executeRaw`
        UPDATE "transcript_span" AS s
        SET "ordinal" = placed."position"
        FROM (
          SELECT "id", (row_number() OVER (ORDER BY "start_sample") - 1)::int AS "position"
          FROM "transcript_span"
          WHERE "workspace_id" = ${workspaceId}::uuid
        ) AS placed
        WHERE s."id" = placed."id"
      `;
      // Only the two figures: the workspace's update time is left alone, so
      // the cutover does not look like somebody's work on the check.
      await tx.$executeRaw`
        UPDATE "transcript_workspace" AS w
        SET "span_count" = totals."count", "span_duration_seconds" = totals."seconds"
        FROM (
          SELECT count(*)::int AS "count", sum("end_seconds" - "start_seconds") AS "seconds"
          FROM "transcript_span"
          WHERE "workspace_id" = ${workspaceId}::uuid
        ) AS totals
        WHERE w."id" = ${workspaceId}::uuid
      `;

      // Nothing commits unless the pieces are in the order of the recording,
      // numbered from zero without a hole, and the segments are the ones that
      // were there, in the order they were in.
      const after = await tx.transcriptSpan.findMany({
        where: { workspaceId },
        orderBy: { ordinal: "asc" },
        select: { id: true, kind: true, ordinal: true, startSample: true, currentRevisionId: true },
      });
      const ordered = after.every(
        (piece, index) =>
          piece.ordinal === index &&
          piece.currentRevisionId !== null &&
          (index === 0 || piece.startSample > after[index - 1].startSample)
      );
      const segmentsAfter = after.filter((piece) => piece.kind === "SEGMENT").map((piece) => piece.id);
      const sameSegments =
        segmentsAfter.length === segments.length && segmentsAfter.every((id, index) => id === segments[index].id);
      if (!ordered || !sameSegments || after.length !== segments.length + gaps.length) {
        throw new Error("the stored pieces did not come out in the order of the recording; nothing was changed");
      }
      return { status: "stored" as const, segments: segments.length, gaps: gaps.length };
    },
    { maxWait: 10_000, timeout: 60_000 }
  );

  return {
    workspaceId,
    ...structure,
    marks: await carryMarks(workspaceId, options.apply && structure.status !== "no_gaps"),
  };
}

/**
 * What one person said about a gap under ADR 0017, said again in the terms
 * every piece now has: "nothing to transcribe" is that person's approval of
 * the empty text, "speech missing" the transcription-missing flag. Both go
 * through the ordinary services under a key derived from the mark, so a rerun
 * records nothing twice. The approval is of the gap's empty machine text,
 * which is what the mark was about, whatever the gap says by now: a mark
 * carried earlier replays, and one that comes after somebody wrote text into
 * the gap is not carried. Neither is one that people have decided on or
 * flagged since the gap was stored, when a run stopped before carrying: an
 * approval added now would count as later than their objection and lift it.
 * A mark that cannot be carried (its author is gone or has withdrawn
 * consent, the gap has moved on) is reported and stays in its table.
 */
async function carryMarks(workspaceId: string, apply: boolean): Promise<StoreGapsReport["marks"]> {
  const marks = await prisma.$queryRaw<
    { id: string; startSample: number; kind: "NOTHING_TO_TRANSCRIBE" | "SPEECH_MISSING" | null; userId: string | null }[]
  >`
    SELECT DISTINCT ON ("start_sample")
      "id", "start_sample" AS "startSample", "kind", "user_id" AS "userId"
    FROM "transcript_gap_mark_event"
    WHERE "workspace_id" = ${workspaceId}::uuid
    ORDER BY "start_sample", "sequence" DESC
  `;
  const result = { approvals: 0, flags: 0, notCarried: [] as string[] };
  for (const mark of marks) {
    if (mark.kind === null) continue;
    if (!apply) {
      result[mark.kind === "NOTHING_TO_TRANSCRIBE" ? "approvals" : "flags"] += 1;
      continue;
    }
    const gap = await prisma.transcriptSpan.findFirst({
      where: { workspaceId, kind: "GAP", startSample: mark.startSample },
      select: {
        id: true,
        revisions: { where: { origin: "MACHINE", previousRevisionId: null }, select: { id: true }, take: 1 },
      },
    });
    const machineRevisionId = gap?.revisions[0]?.id;
    if (!gap || !machineRevisionId || !mark.userId) {
      result.notCarried.push(`${mark.startSample}: ${gap ? "its author is gone" : "no gap starts there"}`);
      continue;
    }
    const command = { workspaceId, spanId: gap.id, userId: mark.userId, idempotencyKey: `gap-mark-${mark.id}` };
    const mine = { workspaceId, actorKey: mark.userId, idempotencyKey: command.idempotencyKey };
    const [carriedBefore, workSince] = await Promise.all([
      Promise.all([
        prisma.transcriptSpanDecision.count({ where: mine }),
        prisma.transcriptSpanFlagEvent.count({ where: mine }),
      ]),
      Promise.all([
        prisma.transcriptSpanDecision.count({ where: { spanId: gap.id } }),
        prisma.transcriptSpanFlagEvent.count({ where: { spanId: gap.id } }),
      ]),
    ]);
    if (carriedBefore[0] + carriedBefore[1] === 0 && workSince[0] + workSince[1] > 0) {
      result.notCarried.push(`${mark.startSample}: people have decided on the gap since it was stored`);
      continue;
    }
    try {
      if (mark.kind === "NOTHING_TO_TRANSCRIBE") {
        await recordDecision({
          ...command,
          kind: "APPROVE",
          expectedRevisionId: machineRevisionId,
          // The mark did not record listening, and neither does the approval.
          playback: { heardFraction: 0, minPlaybackRate: 1, maxPlaybackRate: 1 },
        });
        result.approvals += 1;
      } else {
        await recordFlag({ ...command, kind: "TRANSCRIPTION_MISSING", action: "SET" });
        result.flags += 1;
      }
    } catch (error) {
      if (!(error instanceof CorrectionError)) throw error;
      result.notCarried.push(`${mark.startSample}: ${error.code}`);
    }
  }
  return result;
}
