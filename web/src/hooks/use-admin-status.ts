"use client";

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { useSession } from "@/contexts/session-context";
import { ALL_SPRAVA_PAGE_IDS, type SpravaPageId } from "@/lib/access/sprava-pages";
import { fetchJson } from "@/lib/api/fetch-json";
import { ADMIN_STATUS_QUERY_PROFILE } from "@/lib/query/profiles";

interface AdminPermissions {
  isSuperadmin: boolean;
  isAdmin: boolean;
  canAccessAdmin: boolean;
  /** The administration pages this person may open. */
  spravaPages: SpravaPageId[];
}

interface AdminStatus extends AdminPermissions {
  isLoading: boolean;
  isError: boolean;
}

const adminPermissionsSchema = z.object({
  isSuperadmin: z.boolean(),
  isAdmin: z.boolean(),
  canAccessAdmin: z.boolean(),
  spravaPages: z.array(z.enum(ALL_SPRAVA_PAGE_IDS)),
});

const defaultPermissions: AdminPermissions = {
  isSuperadmin: false,
  isAdmin: false,
  canAccessAdmin: false,
  spravaPages: [],
};

/**
 * Hook to check current user's admin permissions
 * Uses React Query with caching (5 min stale time)
 */
export function useAdminStatus(): AdminStatus {
  const { session, isPending } = useSession();
  const isAuthenticated = !!session?.user;

  const { data, isLoading, isError } = useQuery<AdminPermissions>({
    queryKey: ["me", "permissions"],
    queryFn: () =>
      fetchJson<AdminPermissions>("/api/me/permissions", {
        schema: adminPermissionsSchema,
      }),
    enabled: isAuthenticated,
    ...ADMIN_STATUS_QUERY_PROFILE,
  });

  return {
    ...(data ?? defaultPermissions),
    isLoading: isLoading || isPending,
    isError,
  };
}
