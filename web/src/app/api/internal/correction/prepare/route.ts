import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { validateRequestBody } from "@/lib/api";
import { assertArchiveCatalogId } from "@/lib/archive";
import { handleCorrectionRouteError } from "@/lib/correction/route-errors";
import { startWorkspace } from "@/lib/correction/workspace-service";
import { resolveTranscriptsPath } from "@/lib/paths";
import { authorizeJobServiceRequest } from "@/lib/security/job-service-auth";
import { HashSchema, TimestampIdSchema } from "@/lib/validation/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PrepareSchema = z
  .object({
    catalogId: TimestampIdSchema,
    audioHash: HashSchema,
    /** The transcript to build the workspace on, as `<workflow>/<output component>` */
    sourceBackend: z.string().trim().min(3).max(255),
    /** Archives the recording's live workspace, whatever it was built on; without it that workspace refuses the start */
    archiveReason: z.string().trim().min(1).max(500).optional(),
    /** With archiveReason: also replace a workspace that holds text, decisions, comments or flags by people */
    archiveHumanWork: z.boolean().optional(),
  })
  .strict()
  .refine((body) => !body.archiveHumanWork || body.archiveReason !== undefined, {
    message: "archiveHumanWork needs archiveReason",
    path: ["archiveHumanWork"],
  });

/**
 * POST /api/internal/correction/prepare
 *
 * Starts a recording's transcript check from a named machine transcript, so an
 * operator can prepare recordings on a transcript that is not the default one.
 * The start is the ordinary one (same eligibility, guide, frozen copy and
 * spans), with no person as its starter. Called from the host; the job-service
 * secret authorizes it, as for the other host calls.
 */
export async function POST(request: NextRequest) {
  try {
    const authError = authorizeJobServiceRequest(request);
    if (authError) return authError;

    const bodyResult = await validateRequestBody(request, PrepareSchema);
    if (!bodyResult.success) return bodyResult.response;
    const { catalogId, audioHash, sourceBackend, archiveReason, archiveHumanWork } = bodyResult.data;
    await assertArchiveCatalogId(catalogId);

    const workspace = await startWorkspace({
      catalogId,
      audioHash,
      transcriptsPath: resolveTranscriptsPath(catalogId),
      userId: null,
      sourceBackend,
      replaceExisting: archiveReason
        ? { reason: archiveReason, includingHumanWork: archiveHumanWork === true }
        : null,
    });
    return NextResponse.json({ workspace }, { status: 201 });
  } catch (error) {
    return handleCorrectionRouteError(error, "create");
  }
}
