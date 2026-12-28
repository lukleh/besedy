import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";
import { requireAuth } from "@/lib/auth/permissions";
import { requireCatalogManagementAccess } from "@/lib/access/catalog-management-route-access";
import { canManageCatalogConfiguration } from "@/lib/policy/catalog";
import { TimestampIdParamSchema, UpdateCatalogSchema } from "@/lib/validation/schemas";
import {
  validateMutationSource,
  validateParams,
  validateRequestBody,
  notFound,
  handlePrismaError,
} from "@/lib/api";
import { logCatalogLifecycleEvent } from "@/lib/audit/logger";

export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * PUT /api/catalogs/:id - Rename the catalog
 *
 * Its source paths are changed on the server (npm run archive:register).
 */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    // Keep the handler-level check as defense in depth for direct invocation
    // paths that bypass proxy enforcement, including route unit tests.
    const sourceError = validateMutationSource(request);
    if (sourceError) return sourceError;

    const currentUserId = await requireAuth();

    const paramsResult = validateParams(await params, TimestampIdParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const { id } = paramsResult.data;

    const access = await requireCatalogManagementAccess(id, {
      userId: currentUserId,
      activeCatalogOnly: false,
      auditResource: "catalog_settings",
      auditResourceId: id,
      deniedMessage: "Admin access required to update catalog settings",
      deniedReason: "Admin access required to update catalog settings",
      authorize: canManageCatalogConfiguration,
    });
    if (!access.ok) {
      return access.response;
    }

    const bodyResult = await validateRequestBody(request, UpdateCatalogSchema);
    if (!bodyResult.success) return bodyResult.response;
    const { label } = bodyResult.data;

    const existing = await prisma.workflowGroup.findUnique({
      where: { id },
      select: { label: true },
    });
    if (!existing) {
      return notFound("catalog");
    }

    if (label !== existing.label) {
      await prisma.workflowGroup.update({ where: { id }, data: { label }, select: { id: true } });
      await logCatalogLifecycleEvent({
        actorId: access.userId,
        action: "CATALOG_UPDATED",
        catalogId: id,
        catalogLabel: label,
        details: { changes: { label: { from: existing.label, to: label } } },
      });
    }

    return NextResponse.json({ id, label });
  } catch (error) {
    return handlePrismaError(error, "catalog", "update");
  }
}
