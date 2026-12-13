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
  /** Marks standing on gaps from ADR 0017, for a person to say again */
  oldMarks: { startSeconds: number; kind: string; by: string | null }[];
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
    oldMarks: await standingMarks(workspaceId),
  };
}

/**
 * The marks standing on the workspace's gaps from ADR 0017 ("nothing to
 * transcribe", "speech missing"). They are not converted: a person says the
 * same again on the gap, as an approval or the transcription-missing flag.
 * Reported so that nobody's mark is dropped without being seen.
 */
async function standingMarks(workspaceId: string): Promise<StoreGapsReport["oldMarks"]> {
  const marks = await prisma.$queryRaw<{ startSample: number; kind: string | null; by: string | null }[]>`
    SELECT DISTINCT ON (m."start_sample")
      m."start_sample" AS "startSample", m."kind"::text AS "kind", u."name" AS "by"
    FROM "transcript_gap_mark_event" AS m
    LEFT JOIN "users" AS u ON u."id" = m."user_id"
    WHERE m."workspace_id" = ${workspaceId}::uuid
    ORDER BY m."start_sample", m."sequence" DESC
  `;
  return marks
    .filter((mark) => mark.kind !== null)
    .map((mark) => ({ startSeconds: mark.startSample / GAP_SAMPLE_RATE, kind: mark.kind as string, by: mark.by }));
}
