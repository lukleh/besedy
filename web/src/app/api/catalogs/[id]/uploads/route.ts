import { NextRequest, NextResponse } from "next/server";
import { getCatalogCapability } from "@/lib/access/capabilities";
import { handlePrismaError, validateParams } from "@/lib/api";
import { AuthError, requireAuth } from "@/lib/auth/permissions";
import prisma from "@/lib/db";
import {
  INTAKE_INCLUDE,
  reconcileActiveIntakes,
  serializeUploadResult,
} from "@/lib/ingest/server";
import type { UploadResult } from "@/lib/ingest/types";
import { TimestampIdParamSchema } from "@/lib/validation/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET - the last uploads and how they turned out, for those who look after the
 * catalog but do not upload. Uploading, retrying and removing stay under
 * /api/admin/ingest, which also shows what is left out here.
 */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const paramsResult = validateParams(await params, TimestampIdParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const catalogId = paramsResult.data.id;

    const userId = await requireAuth();
    const capability = await getCatalogCapability(catalogId, userId);
    if (!capability.catalogExists || !capability.hasAccess) {
      throw new AuthError("Catalog not found", 404);
    }
    if (!capability.canPublishTranscript) {
      throw new AuthError("Access denied to the uploads", 403);
    }

    const rows = await prisma.recordingIntake.findMany({
      where: { workflowGroupId: catalogId },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: INTAKE_INCLUDE,
    });
    // Also ends the uploads whose run stopped without a report, or they would
    // look as if they were still running until a system administrator came.
    const intakes = await reconcileActiveIntakes(rows);

    // Whoever publishes transcripts also sees unreleased material, so every
    // recording that is in the catalog can be opened. Some uploads have none:
    // it was removed later, or the catalog could not be updated.
    const recordings = await prisma.catalogEntry.findMany({
      where: {
        workflowGroupId: catalogId,
        audioHash: { in: intakes.flatMap(({ row }) => row.audioHash ?? []) },
      },
      select: { audioHash: true },
    });
    const openableHashes = new Set(recordings.map(({ audioHash }) => audioHash));

    return NextResponse.json<{ intakes: UploadResult[] }>({
      intakes: intakes.map((intake) => serializeUploadResult(intake, openableHashes)),
    });
  } catch (error) {
    return handlePrismaError(error, "upload", "fetch");
  }
}
