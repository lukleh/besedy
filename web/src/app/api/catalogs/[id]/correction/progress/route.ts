import { NextRequest, NextResponse } from "next/server";
import { validateParams } from "@/lib/api/validation";
import { TimestampIdParamSchema } from "@/lib/validation/schemas";
import { getCatalogCapability } from "@/lib/access/capabilities";
import { canSeeCheckProgress } from "@/lib/access/sprava-pages";
import { AuthError, requireAuth } from "@/lib/auth/permissions";
import { loadCorrectionAdminOverview } from "@/lib/correction/admin-overview";
import { handleCorrectionRouteError } from "@/lib/correction/route-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET - how far the transcript checks have got across the catalog, who is
 * working where, what waits for a second person and which spans are disputed.
 *
 * It names people and what each has done, so it is for those who look after the
 * checks, not for everyone who corrects. It is limited to the events they may
 * see.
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
    if (!canSeeCheckProgress(capability)) {
      throw new AuthError("Access denied to the progress of transcript checks", 403);
    }

    const overview = await loadCorrectionAdminOverview({
      catalogId,
      actorKey: userId,
      canSeeUnreleased: capability.canSeeUnreleased,
    });

    return NextResponse.json({ catalogId, ...overview });
  } catch (error) {
    return handleCorrectionRouteError(error, "fetch");
  }
}
