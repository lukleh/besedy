import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { validateParams, validateRequestBody } from "@/lib/api/validation";
import { CatalogHashParamSchema } from "@/lib/validation/schemas";
import { requireCorrectionAccess } from "@/lib/correction/access";
import { listGaps, recordGapMark } from "@/lib/correction/gap-service";
import { handleCorrectionRouteError } from "@/lib/correction/route-errors";
import { requireActiveWorkspace } from "@/lib/correction/workspace-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ id: string; hash: string }>;
}

/** GET - the stretches no span covers, each with its current mark (ADR 0017). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const paramsResult = validateParams(await params, CatalogHashParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const { id: catalogId, hash } = paramsResult.data;

    await requireCorrectionAccess(catalogId, hash, "correct");
    const workspace = await requireActiveWorkspace(catalogId, hash);

    return NextResponse.json({ workspaceId: workspace.id, gaps: await listGaps(workspace.id) });
  } catch (error) {
    return handleCorrectionRouteError(error, "fetch");
  }
}

const MarkSchema = z
  .object({
    startSample: z.number().int().min(0),
    /** null clears the mark */
    kind: z.enum(["NOTHING_TO_TRANSCRIBE", "SPEECH_MISSING"]).nullable(),
    idempotencyKey: z.string().min(1).max(64).nullish(),
  })
  .strict();

/** POST - mark, re-mark or clear one stretch. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const paramsResult = validateParams(await params, CatalogHashParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const { id: catalogId, hash } = paramsResult.data;

    const bodyResult = await validateRequestBody(request, MarkSchema);
    if (!bodyResult.success) return bodyResult.response;
    const body = bodyResult.data;

    const { userId } = await requireCorrectionAccess(catalogId, hash, "correct");
    const workspace = await requireActiveWorkspace(catalogId, hash);

    const result = await recordGapMark({
      workspaceId: workspace.id,
      userId,
      startSample: body.startSample,
      kind: body.kind,
      idempotencyKey: body.idempotencyKey ?? null,
    });
    return NextResponse.json(result);
  } catch (error) {
    return handleCorrectionRouteError(error, "update");
  }
}
