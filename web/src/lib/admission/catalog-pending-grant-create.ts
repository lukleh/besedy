import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";
import { requireArchive } from "@/lib/archive";
import { requireAuth } from "@/lib/auth/permissions";
import { canChangeAccountAccess } from "@/lib/policy/actor";
import { resolveCatalogManagementActor } from "@/lib/access/catalog-management-route-access";
import {
  logCatalogAccessEvent,
  logPendingCatalogGrantEvent,
} from "@/lib/audit/logger";
import {
  AdminDeniedAdmissionReopenError,
  PendingAdmissionUnavailableError,
  syncPendingAdmissionState,
} from "@/lib/admission/pending-admission-sync";
import { CreatePendingCatalogGrantSchema } from "@/lib/validation/schemas";
import {
  validateRequestBody,
  badRequest,
  forbidden,
  notFound,
  conflict,
  handlePrismaError,
} from "@/lib/api";
import { grantFieldsForRole } from "@/lib/policy/catalog-permissions";
import {
  canAttemptCatalogManagement,
  canGrantCatalogGrant,
  canManageExistingCatalogGrant,
  isSelfCatalogAccessChange,
} from "@/lib/policy/catalog";

export async function createPendingCatalogGrant(
  request: NextRequest,
  catalogId: string
) {
  try {
    const userId = await requireAuth();
    const archive = await requireArchive();
    if (catalogId !== archive.id) return notFound("catalog");

    const managementAccess = await resolveCatalogManagementActor(catalogId, {
      userId,
      activeCatalogOnly: false,
    });
    if (!managementAccess.ok) {
      return managementAccess.response;
    }

    if (!canAttemptCatalogManagement(managementAccess.policyContext)) {
      return forbidden("Catalog access-management permission required");
    }

    const bodyResult = await validateRequestBody(
      request,
      CreatePendingCatalogGrantSchema
    );
    if (!bodyResult.success) return bodyResult.response;
    const { email, role, extraPermissions, message } = bodyResult.data;

    if (
      !canGrantCatalogGrant(
        managementAccess.policyContext,
        role,
        extraPermissions
      )
    ) {
      return forbidden(
        "Only catalog administrators can grant this role or extras"
      );
    }

    const catalog = await prisma.workflowGroup.findUnique({
      where: { id: catalogId },
      select: { id: true, label: true, isActive: true },
    });

    if (!catalog?.isActive) {
      return notFound("catalog");
    }

    const existingUser = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        status: true,
        isAdmin: true,
        isSuperadmin: true,
        catalogAccess: {
          where: { catalogId },
          select: { role: true },
        },
      },
    });

    // An invitation to an address that already has an account grants directly,
    // so it is an access change like any other and answers to the same rule.
    // An address with no account cannot be the actor: they are signed in.
    if (isSelfCatalogAccessChange(userId, existingUser?.id)) {
      return badRequest(
        "Cannot grant yourself access. Ask another admin or owner to do this."
      );
    }

    if (
      existingUser &&
      !canChangeAccountAccess(managementAccess.actor, existingUser)
    ) {
      return forbidden("Only system administrators can change an admin's access");
    }

    if (existingUser?.catalogAccess && existingUser.catalogAccess.length > 0) {
      return conflict("User already has access to this catalog");
    }

    if (existingUser) {
      const newAccess = await prisma.catalogAccess.create({
        data: {
          userId: existingUser.id,
          catalogId,
          ...grantFieldsForRole(role, extraPermissions),
          grantedById: userId,
          notes: message || "Added via catalog settings",
        },
      });

      await logCatalogAccessEvent({
        actorId: userId,
        action: "CATALOG_ACCESS_GRANTED",
        accessResourceId: newAccess.id,
        targetUserId: existingUser.id,
        targetEmail: email,
        catalogId,
        catalogLabel: catalog.label,
        role: newAccess.role,
        details: {
          targetUserId: existingUser.id,
          email,
          catalogId,
          role,
          extraPermissions,
          catalogLabel: catalog.label,
          userStatus: existingUser.status,
        },
      });

      return NextResponse.json({
        id: newAccess.id,
        email,
        role,
        extraPermissions,
        catalogId,
        catalogLabel: catalog.label,
        userStatus: existingUser.status,
        isNewUser: false,
      });
    }

    const [existingAdmission, existingPendingGrant] = await Promise.all([
      prisma.portalAdmission.findUnique({
        where: { email },
        select: {
          status: true,
        },
      }),
      prisma.pendingCatalogGrant.findUnique({
        where: {
          email_catalogId: {
            email,
            catalogId,
          },
        },
        select: {
          role: true,
          extraPermissions: true,
          status: true,
        },
      }),
    ]);

    if (
      existingPendingGrant &&
      !canManageExistingCatalogGrant(managementAccess.policyContext, {
        role: existingPendingGrant.role,
        extras: existingPendingGrant.extraPermissions,
      })
    ) {
      return forbidden("Only catalog administrators can modify this access");
    }

    if (existingAdmission?.status === "CLAIMED") {
      return conflict("User has already claimed portal access");
    }

    const isUpdatedPendingGrant = Boolean(existingPendingGrant);

    await prisma.$transaction(async (tx) => {
      const pendingAdmissionInput = {
        email,
        catalogId,
        role,
        extraPermissions,
        createdById: userId,
        createdAt: new Date(),
        notes: message || "Added via catalog settings",
      };

      await syncPendingAdmissionState(
        pendingAdmissionInput,
        {
          allowAdminDeniedReopen: managementAccess.actor.isCatalogAdmin,
          expectedGrant: existingPendingGrant,
        },
        tx
      );
    });

    await logPendingCatalogGrantEvent({
      actorId: userId,
      action: isUpdatedPendingGrant
        ? "PENDING_CATALOG_GRANT_UPDATED"
        : "PENDING_CATALOG_GRANT_CREATED",
      resourceId: `${email}:${catalogId}`,
      email,
      catalogId,
      catalogLabel: catalog.label,
      role,
      details: {
        email,
        portalAdmissionResourceId: email,
        catalogId,
        role,
        extraPermissions,
        catalogLabel: catalog.label,
      },
    });

    return NextResponse.json({
      id: email,
      email,
      role,
      extraPermissions,
      catalogId,
      catalogLabel: catalog.label,
      userStatus: "PENDING",
      isNewUser: true,
      isUpdatedPendingGrant,
    });
  } catch (error) {
    if (error instanceof PendingAdmissionUnavailableError)
      return conflict(error.message);
    if (error instanceof AdminDeniedAdmissionReopenError) {
      return forbidden(
        "Only administrators can reopen admin-denied admissions"
      );
    }
    return handlePrismaError(error, "pending catalog grant", "create");
  }
}
