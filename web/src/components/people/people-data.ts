"use client";

import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { AccessStatus, CatalogRole } from "@/generated/prisma/enums";
import { fetchJson } from "@/lib/api/fetch-json";
import {
  GRANTABLE_EXTRA_PERMISSIONS,
  type GrantableExtraPermission,
} from "@/lib/policy/catalog-permissions";
import { AUTH_SENSITIVE_QUERY_OPTIONS } from "@/lib/query/auth-sensitive";

const actorSchema = z
  .object({ id: z.string(), name: z.string().nullable(), email: z.string().nullable() })
  .nullable();

const accessResponseSchema = z.object({
  accessList: z.array(
    z.object({
      userId: z.string(),
      role: z.nativeEnum(CatalogRole),
      extraPermissions: z.array(z.string()),
      canManage: z.boolean(),
      canRevoke: z.boolean(),
      status: z.nativeEnum(AccessStatus),
      notes: z.string().nullable(),
      createdAt: z.string(),
      revokedAt: z.string().nullable(),
      user: z.object({
        name: z.string().nullable(),
        email: z.string().nullable(),
        status: z.string().optional(),
      }),
      grantedBy: actorSchema,
      revokedBy: actorSchema,
    })
  ),
  manageableRoles: z.array(z.nativeEnum(CatalogRole)),
  canManageExtras: z.boolean(),
  grantableExtraPermissions: z.array(z.enum(GRANTABLE_EXTRA_PERMISSIONS)),
});

const pendingResponseSchema = z.object({
  pendingUsers: z.array(
    z.object({
      id: z.string(),
      email: z.string(),
      role: z.nativeEnum(CatalogRole),
      extraPermissions: z.array(z.string()),
      canManage: z.boolean(),
      notes: z.string().nullable(),
      createdAt: z.string(),
      grantedBy: actorSchema,
    })
  ),
});

type AccessResponse = z.infer<typeof accessResponseSchema>;
type PendingResponse = z.infer<typeof pendingResponseSchema>;

/** One person in the list, whether they already have an account or not. */
export interface Person {
  key: string;
  /** Null for a person who was added and has not signed in yet. */
  userId: string | null;
  /** The address of an added person who has no account yet. */
  pendingId: string | null;
  state: "active" | "waiting" | "removed";
  isBlocked: boolean;
  name: string | null;
  email: string | null;
  role: CatalogRole;
  extraPermissions: string[];
  notes: string | null;
  addedAt: string;
  addedBy: string | null;
  removedAt: string | null;
  removedBy: string | null;
  canManage: boolean;
  canRevoke: boolean;
}

/** What the server lets the viewer do; the controls offer nothing else. */
export interface PeoplePermissions {
  manageableRoles: CatalogRole[];
  canManageExtras: boolean;
  grantableExtraPermissions: GrantableExtraPermission[];
}

const nameOf = (actor: z.infer<typeof actorSchema>) => actor?.name ?? actor?.email ?? null;

function toPeople(access: AccessResponse, pending: PendingResponse): Person[] {
  return [
    ...access.accessList.map((grant): Person => ({
      key: grant.userId,
      userId: grant.userId,
      pendingId: null,
      state:
        grant.status === "REVOKED"
          ? "removed"
          : grant.user.status === "PENDING"
            ? "waiting"
            : "active",
      isBlocked: grant.user.status === "BLOCKED",
      name: grant.user.name,
      email: grant.user.email,
      role: grant.role,
      extraPermissions: grant.extraPermissions,
      notes: grant.notes,
      addedAt: grant.createdAt,
      addedBy: nameOf(grant.grantedBy),
      removedAt: grant.revokedAt,
      removedBy: nameOf(grant.revokedBy),
      canManage: grant.canManage,
      canRevoke: grant.canRevoke,
    })),
    ...pending.pendingUsers.map((grant): Person => ({
      key: `pending:${grant.id}`,
      userId: null,
      pendingId: grant.id,
      state: "waiting",
      isBlocked: false,
      name: null,
      email: grant.email,
      role: grant.role,
      extraPermissions: grant.extraPermissions,
      notes: grant.notes,
      addedAt: grant.createdAt,
      addedBy: nameOf(grant.grantedBy),
      removedAt: null,
      removedBy: null,
      canManage: grant.canManage,
      canRevoke: grant.canManage,
    })),
  ];
}

const peopleKey = (catalogId: string) => ["people", catalogId];

/**
 * Everybody with access to the catalog, waiting for it, or cut off from it.
 *
 * `isCurrent` is false from the start of a change until the list has been read
 * again. Nobody may be opened for editing then: the form would start from the
 * old values, and saving it would undo the change. While `isChanging`, the panel
 * that sent the change stays open, because only it can say that it failed.
 */
export function usePeople(catalogId: string) {
  const isChanging = useIsMutating({ mutationKey: peopleKey(catalogId) }) > 0;
  const query = useQuery({
    queryKey: peopleKey(catalogId),
    queryFn: async (): Promise<{ people: Person[]; permissions: PeoplePermissions }> => {
      const [access, pending] = await Promise.all([
        fetchJson<AccessResponse>(`/api/catalogs/${catalogId}/access`, {
          schema: accessResponseSchema,
        }),
        fetchJson<PendingResponse>(`/api/catalogs/${catalogId}/pending-catalog-grants`, {
          schema: pendingResponseSchema,
        }),
      ]);
      const { manageableRoles, canManageExtras, grantableExtraPermissions } = access;
      return {
        people: toPeople(access, pending),
        permissions: { manageableRoles, canManageExtras, grantableExtraPermissions },
      };
    },
    ...AUTH_SENSITIVE_QUERY_OPTIONS,
  });
  // Not isFetching: without a connection the refresh waits, and is not fetching.
  const isCurrent = !isChanging && query.fetchStatus === "idle" && !query.isError;
  return { ...query, isCurrent, isChanging };
}

/**
 * Changes somebody's access. The list is read again even after a failure, which
 * may have come after the change was made.
 */
export function usePeopleChange(
  catalogId: string,
  { change, onSuccess }: { change: () => Promise<unknown>; onSuccess?: () => void }
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: peopleKey(catalogId),
    mutationFn: change,
    // Without a connection it fails at once, instead of being sent some time later.
    networkMode: "always",
    onSuccess,
    onSettled: async () => {
      // A first read still under way would otherwise count as the new one.
      await queryClient.cancelQueries({ queryKey: peopleKey(catalogId) });
      // Not awaited: what the change has done is known before the list is.
      void queryClient.invalidateQueries({ queryKey: peopleKey(catalogId) });
    },
  });
}
