import type { UserStatus } from "@/generated/prisma/client";
import prisma from "@/lib/db";
import { assertArchiveCatalogId, requireArchive } from "@/lib/archive";
import type { CatalogGrant } from "@/lib/policy/catalog-permissions";

export type SystemRole = "USER" | "ADMIN" | "SUPERADMIN";

export interface PortalActorContext {
  userId: string | null;
  isAuthenticated: boolean;
  userStatus: UserStatus | null;
  systemRole: SystemRole;
  canEnterPortal: boolean;
}

export interface CatalogActorContext extends PortalActorContext {
  catalogId: string;
  catalogExists: boolean;
  catalogGrant: CatalogGrant | null;
  hasCatalogAccess: boolean;
  isCatalogAdmin: boolean;
}

export function hasSystemCatalogAuthority(
  actor: Pick<PortalActorContext, "systemRole">
): boolean {
  return actor.systemRole === "ADMIN" || actor.systemRole === "SUPERADMIN";
}

/**
 * A system admin who may currently use the portal.
 *
 * The one rule behind the admin capability and behind the catalog paths a
 * catalog grant does not cover, so the routes and the pages that offer them
 * cannot drift.
 */
export function hasSystemAdminAuthority(
  actor: Pick<PortalActorContext, "canEnterPortal" | "systemRole">
): boolean {
  return actor.canEnterPortal && hasSystemCatalogAuthority(actor);
}

/**
 * Whether the actor may change this account's catalog access.
 *
 * The access routes also set the account's display name, and a system admin
 * reaches the catalog without a grant. So an admin's account answers only to
 * other system admins, never to a catalog role.
 */
export function canChangeAccountAccess(
  actor: Pick<PortalActorContext, "systemRole">,
  account: { isAdmin: boolean; isSuperadmin: boolean }
): boolean {
  return (
    hasSystemCatalogAuthority(actor) ||
    !(account.isAdmin || account.isSuperadmin)
  );
}

interface ResolveCatalogActorContextOptions {
  activeCatalogOnly?: boolean;
}

async function resolveUserId(userId?: string): Promise<string | null> {
  if (userId !== undefined) {
    return userId;
  }

  // Service callers such as MCP always provide a verified user ID. Load the
  // request/session stack only for browser-facing callers that need it, so a
  // reusable policy import does not initialize Better Auth as a side effect.
  const { getCurrentUserId } = await import("@/lib/auth/session");
  return getCurrentUserId();
}

export async function resolvePortalActorContext(
  userId?: string
): Promise<PortalActorContext> {
  const resolvedUserId = await resolveUserId(userId);
  if (!resolvedUserId) {
    return {
      userId: null,
      isAuthenticated: false,
      userStatus: null,
      systemRole: "USER",
      canEnterPortal: false,
    };
  }

  const user = await prisma.user.findUnique({
    where: { id: resolvedUserId },
    select: {
      status: true,
      isAdmin: true,
      isSuperadmin: true,
    },
  });
  if (!user || user.status !== "ACTIVE") {
    return {
      userId: resolvedUserId,
      isAuthenticated: true,
      userStatus: user?.status ?? null,
      systemRole: "USER",
      canEnterPortal: false,
    };
  }

  const archive = await requireArchive();
  const systemRole: SystemRole = user.isSuperadmin
    ? "SUPERADMIN"
    : user.isAdmin
      ? "ADMIN"
      : "USER";
  let canEnterPortal = true;
  if (systemRole === "USER") {
    const access = await prisma.catalogAccess.findUnique({
      where: {
        userId_catalogId: { userId: resolvedUserId, catalogId: archive.id },
      },
      select: { status: true },
    });
    canEnterPortal = access?.status === "ACTIVE";
  }

  return {
    userId: resolvedUserId,
    isAuthenticated: true,
    userStatus: user.status,
    systemRole,
    canEnterPortal,
  };
}

export async function resolveCatalogActorContext(
  catalogId: string,
  userId?: string,
  options: ResolveCatalogActorContextOptions = {}
): Promise<CatalogActorContext> {
  await assertArchiveCatalogId(catalogId);
  const [portal, catalog] = await Promise.all([
    resolvePortalActorContext(userId),
    prisma.workflowGroup.findFirst({
      where: {
        id: catalogId,
        ...(options.activeCatalogOnly === false ? {} : { isActive: true }),
      },
      select: { id: true },
    }),
  ]);
  const catalogExists = !!catalog;

  if (!catalogExists || !portal.userId || !portal.canEnterPortal) {
    return {
      ...portal,
      catalogId,
      catalogExists,
      catalogGrant: null,
      hasCatalogAccess: false,
      isCatalogAdmin: false,
    };
  }

  const hasSystemAuthority = hasSystemCatalogAuthority(portal);

  const access = hasSystemAuthority
    ? null
    : await prisma.catalogAccess.findUnique({
        where: {
          userId_catalogId: {
            userId: portal.userId,
            catalogId,
          },
        },
        select: {
          role: true,
          extraPermissions: true,
          status: true,
        },
      });

  const catalogGrant: CatalogGrant | null =
    access?.status === "ACTIVE"
      ? {
          role: access.role,
          extras: access.extraPermissions ?? [],
        }
      : null;
  const isCatalogAdmin =
    hasSystemAuthority || catalogGrant?.role === "catalog_admin";

  return {
    ...portal,
    catalogId,
    catalogExists,
    catalogGrant,
    hasCatalogAccess: isCatalogAdmin || catalogGrant !== null,
    isCatalogAdmin,
  };
}
