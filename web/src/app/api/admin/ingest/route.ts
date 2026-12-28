import { assertArchiveCatalogId, requireArchive } from '@/lib/archive';
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/db";
import { badRequest, handlePrismaError } from "@/lib/api";
import { requireAdminCapability } from "@/lib/access/require-admin";
import { findOpenFailureIds } from "@/lib/ingest/open-failures";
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
 * Lists the newest recording intakes, and every older failure that still waits, with live Prefect
 * state overlaid on queued/running rows.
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
    // The overview counts failures of any age and leads here, so none may be cut off.
    const listed = new Set(newest.map((row) => row.id));
    const cutOff = (await findOpenFailureIds(archive.id)).filter((id) => !listed.has(id));
    const olderFailures = cutOff.length
      ? await prisma.recordingIntake.findMany({
          where: { id: { in: cutOff } },
          orderBy: { createdAt: "desc" },
          include: INTAKE_INCLUDE,
        })
      : [];
    const rows = [...newest, ...olderFailures];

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
