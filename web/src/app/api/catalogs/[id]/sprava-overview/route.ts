import { NextRequest, NextResponse } from "next/server";
import { getAdminCapability, getCatalogCapability } from "@/lib/access/capabilities";
import { forbidden, handlePrismaError, notFound, validateParams } from "@/lib/api";
import { requireAuth } from "@/lib/auth/permissions";
import { loadSpravaOverview } from "@/lib/sprava-overview";
import { TimestampIdParamSchema } from "@/lib/validation/schemas";

export const dynamic = "force-dynamic";

/** GET /api/catalogs/:id/sprava-overview - What waits for this person, and how many people listen */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const userId = await requireAuth();
    const paramsResult = validateParams(await params, TimestampIdParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const catalogId = paramsResult.data.id;

    const [capability, admin] = await Promise.all([
      getCatalogCapability(catalogId, userId),
      getAdminCapability(userId),
    ]);
    if (!capability.catalogExists || !capability.hasAccess) return notFound("catalog");
    if (!capability.canPublishTranscript) return forbidden("Access denied to the overview");

    return NextResponse.json(
      await loadSpravaOverview({ catalogId, userId, capability, isSystemAdmin: admin.canAccessAdmin })
    );
  } catch (error) {
    return handlePrismaError(error, "overview", "fetch");
  }
}
