import { assertArchiveCatalogId, requireArchive } from '@/lib/archive';
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/db";
import { badRequest, handlePrismaError } from "@/lib/api";
import { requireAdminCapability } from "@/lib/access/require-admin";
import { findOpenFailureIds } from "@/lib/ingest/open-failures";
import { ACTIVE_INTAKE_STATUSES } from "@/lib/ingest/types";
import { TimestampIdSchema } from "@/lib/validation/schemas";
import {
  INTAKE_INCLUDE,
  reconcileActiveIntakes,
  serializeIntake,
} from "@/lib/ingest/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ListQuerySchema = z.object({
  catalogId: TimestampIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

/**
 * GET /api/admin/ingest?catalogId=&limit=
 * Lists the newest recording intakes, and every older one that is unfinished or
 * failed and still waits, with live Prefect state overlaid on queued/running rows.
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdminCapability({ message: "Unauthorized" });

    const parsed = ListQuerySchema.safeParse(
      Object.fromEntries(request.nextUrl.searchParams.entries())
    );
    if (!parsed.success) {
      return badRequest(parsed.error.issues[0]?.message || "Invalid query");
    }
    const { catalogId, limit } = parsed.data;
    const archive = await requireArchive();
    if (catalogId) await assertArchiveCatalogId(catalogId);
    const newest = await prisma.recordingIntake.findMany({
      where: { workflowGroupId: archive.id },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: INTAKE_INCLUDE,
    });
    // The overview counts failures of any age and leads here, and an upload or a
    // removal is followed only while it is listed, so none of them may be cut off.
    const olderOpen = await prisma.recordingIntake.findMany({
      where: {
        workflowGroupId: archive.id,
        id: { notIn: newest.map((row) => row.id) },
        OR: [
          { status: { in: ["UPLOADING", ...ACTIVE_INTAKE_STATUSES] } },
          { id: { in: await findOpenFailureIds(archive.id) } },
        ],
      },
      orderBy: { createdAt: "desc" },
      include: INTAKE_INCLUDE,
    });
    const rows = [...newest, ...olderOpen];

    const reconciled = await reconcileActiveIntakes(rows);
    return NextResponse.json({
      intakes: reconciled.map(({ row, prefectStateName, jobStateUnavailable }) =>
        serializeIntake(row, { prefectStateName, jobStateUnavailable })
      ),
    });
  } catch (error) {
    return handlePrismaError(error, "recording ingest", "fetch");
  }
}
