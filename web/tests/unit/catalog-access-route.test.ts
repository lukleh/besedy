import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  GET as getAccess,
  POST as postAccess,
} from "@/app/api/catalogs/[id]/access/route";
import {
  grantForRole,
  type CatalogGrant,
} from "@/lib/policy/catalog-permissions";
import {
  DELETE as deleteAccess,
  PATCH as patchAccess,
  PUT as putAccess,
} from "@/app/api/catalogs/[id]/access/[userId]/route";

vi.mock("@/lib/auth/permissions", () => ({
  requireAuth: vi.fn(),
}));

vi.mock("@/lib/access/catalog-management-route-access", () => ({
  resolveCatalogManagementActor: vi.fn(),
}));

vi.mock("@/lib/audit/logger", () => ({
  logCatalogAccessEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: {
    $transaction: vi.fn(),
    workflowGroup: {
      findUnique: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    catalogAccess: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
  },
}));

const catalogId = "20251225_120000";
const userId = "user12345678901234567890";
const browserMutationHeaders = {
  "Content-Type": "application/json",
  Origin: "http://localhost",
};

function makeManagementAccess({
  resolvedUserId = "owner-1",
  catalogGrant = grantForRole("host"),
  isCatalogAdmin = false,
  canEnterPortal = true,
  catalogExists = true,
}: {
  resolvedUserId?: string;
  catalogGrant?: CatalogGrant | null;
  isCatalogAdmin?: boolean;
  canEnterPortal?: boolean;
  catalogExists?: boolean;
} = {}) {
  return {
    ok: true as const,
    userId: resolvedUserId,
    catalogId,
    actor: {
      catalogExists,
      isCatalogAdmin,
    },
    policyContext: {
      catalogExists,
      canEnterPortal,
      catalogGrant,
      isCatalogAdmin,
    },
  };
}

describe("catalog access routes", () => {
  let requireAuth: ReturnType<typeof vi.fn>;
  let resolveCatalogManagementActor: ReturnType<typeof vi.fn>;
  let prisma: {
    $transaction: ReturnType<typeof vi.fn>;
    workflowGroup: { findUnique: ReturnType<typeof vi.fn> };
    user: {
      findUnique: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
    catalogAccess: {
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    requireAuth = (await import("@/lib/auth/permissions"))
      .requireAuth as ReturnType<typeof vi.fn>;
    resolveCatalogManagementActor = (
      await import("@/lib/access/catalog-management-route-access")
    ).resolveCatalogManagementActor as ReturnType<typeof vi.fn>;
    prisma = (await import("@/lib/db")).default as unknown as typeof prisma;
    prisma.$transaction.mockImplementation(
      async (callback: (tx: typeof prisma) => unknown) => callback(prisma)
    );
  });

  it("GET /api/catalogs/:id/access returns 403 when user cannot manage access", async () => {
    requireAuth.mockResolvedValue("user-1");
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({
        resolvedUserId: "user-1",
        catalogGrant: grantForRole("reader"),
      })
    );
    prisma.workflowGroup.findUnique.mockResolvedValue({
      id: catalogId,
      label: "Test",
    });

    const response = await getAccess(
      new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`),
      { params: Promise.resolve({ id: catalogId }) }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/access-management permission/),
    });
  });

  it("POST /api/catalogs/:id/access blocks OWNER grant for non-admin", async () => {
    requireAuth.mockResolvedValue("owner-1");
    resolveCatalogManagementActor.mockResolvedValue(makeManagementAccess());
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: catalogId });
    prisma.user.findUnique.mockResolvedValue({ id: userId });

    const response = await postAccess(
      new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
        method: "POST",
        headers: browserMutationHeaders,
        body: JSON.stringify({ userId, role: "host", extraPermissions: [] }),
      }),
      { params: Promise.resolve({ id: catalogId }) }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/Only catalog administrators/),
    });
  });

  // EDITOR becomes `curator`, which sees unreleased material; OWNER becomes
  // `host`, which grants access. Both are protected, so both are admin-only.
  it.each(["curator", "host"] as const)(
    "POST /api/catalogs/:id/access blocks %s for a non-admin, because its role carries a protected permission",
    async (role) => {
      requireAuth.mockResolvedValue("owner-1");
      resolveCatalogManagementActor.mockResolvedValue(makeManagementAccess());
      prisma.workflowGroup.findUnique.mockResolvedValue({ id: catalogId });
      prisma.user.findUnique.mockResolvedValue({ id: userId });

      const response = await postAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
          method: "POST",
          headers: browserMutationHeaders,
          body: JSON.stringify({ userId, role, extraPermissions: [] }),
        }),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(403);
      expect(prisma.catalogAccess.create).not.toHaveBeenCalled();
    }
  );

  // Reading is not seeing unreleased material once the level becomes a role, so
  // a holder of manage_access hands it out without an administrator.
  it.each(["listener", "reader", "corrector"] as const)(
    "POST /api/catalogs/:id/access lets a non-admin grant %s",
    async (role) => {
      requireAuth.mockResolvedValue("owner-1");
      resolveCatalogManagementActor.mockResolvedValue(makeManagementAccess());
      prisma.workflowGroup.findUnique.mockResolvedValue({ id: catalogId });
      prisma.user.findUnique.mockResolvedValue({
        id: userId,
        email: "u@test.com",
      });
      prisma.catalogAccess.findUnique.mockResolvedValue(null);
      prisma.catalogAccess.create.mockResolvedValue({
        id: "a",
        userId,
        catalogId,
        status: "ACTIVE",
        createdAt: new Date(),
        user: { id: userId, name: "U", email: "u@test.com" },
      });

      const response = await postAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
          method: "POST",
          headers: browserMutationHeaders,
          body: JSON.stringify({ userId, role, extraPermissions: [] }),
        }),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(201);
    }
  );

  // Nobody changes their own access, administrators included.
  it("POST /api/catalogs/:id/access refuses a grant to the actor themselves", async () => {
    requireAuth.mockResolvedValue(userId);
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({ resolvedUserId: userId, isCatalogAdmin: true })
    );
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: catalogId });
    prisma.user.findUnique.mockResolvedValue({ id: userId });

    const response = await postAccess(
      new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
        method: "POST",
        headers: browserMutationHeaders,
        body: JSON.stringify({ userId, role: "host", extraPermissions: [] }),
      }),
      { params: Promise.resolve({ id: catalogId }) }
    );

    expect(response.status).toBe(400);
    expect(prisma.catalogAccess.create).not.toHaveBeenCalled();
  });

  it("PUT /api/catalogs/:id/access/:userId refuses any change to the actor's own access", async () => {
    requireAuth.mockResolvedValue(userId);
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({ resolvedUserId: userId, isCatalogAdmin: true })
    );
    prisma.catalogAccess.findUnique.mockResolvedValue({
      userId,
      catalogId,
      // A lateral move the old self-check let through: it fired only when an
      // OWNER was leaving OWNER.
      role: "reader",
      status: "ACTIVE",
      user: { id: userId, email: "self@test.com" },
    });

    const response = await putAccess(
      new NextRequest(
        `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
        {
          method: "PUT",
          headers: browserMutationHeaders,
          body: JSON.stringify({ role: "curator", extraPermissions: [] }),
        }
      ),
      { params: Promise.resolve({ id: catalogId, userId }) }
    );

    expect(response.status).toBe(400);
    expect(prisma.catalogAccess.update).not.toHaveBeenCalled();
  });

  it("PATCH /api/catalogs/:id/access/:userId refuses to restore the actor's own access", async () => {
    requireAuth.mockResolvedValue(userId);
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({ resolvedUserId: userId, isCatalogAdmin: true })
    );
    prisma.catalogAccess.findUnique.mockResolvedValue({
      userId,
      catalogId,
      role: "host",
      status: "REVOKED",
      user: { email: "self@test.com" },
    });

    const response = await patchAccess(
      new NextRequest(
        `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
        {
          method: "PATCH",
          headers: browserMutationHeaders,
          body: JSON.stringify({ action: "restore" }),
        }
      ),
      { params: Promise.resolve({ id: catalogId, userId }) }
    );

    expect(response.status).toBe(400);
    expect(prisma.catalogAccess.update).not.toHaveBeenCalled();
  });

  it("POST /api/catalogs/:id/access blocks restoring revoked OWNER access for non-admin", async () => {
    requireAuth.mockResolvedValue("owner-1");
    resolveCatalogManagementActor.mockResolvedValue(makeManagementAccess());
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: catalogId });
    prisma.user.findUnique.mockResolvedValue({ id: userId });
    prisma.catalogAccess.findUnique.mockResolvedValue({
      role: "host",
      extraPermissions: [],
      status: "REVOKED",
    });

    const response = await postAccess(
      new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
        method: "POST",
        headers: browserMutationHeaders,
        // A level the owner may hand out, so the refusal comes from the access
        // being restored rather than from the one being assigned.
        body: JSON.stringify({
          userId,
          role: "listener",
          extraPermissions: [],
        }),
      }),
      { params: Promise.resolve({ id: catalogId }) }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/restore this access/i),
    });
    expect(prisma.catalogAccess.update).not.toHaveBeenCalled();
  });

  it("PUT /api/catalogs/:id/access/:userId rejects updates for revoked access", async () => {
    requireAuth.mockResolvedValue("admin-1");
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({ resolvedUserId: "admin-1", isCatalogAdmin: true })
    );
    prisma.catalogAccess.findUnique.mockResolvedValue({
      user: { id: userId, name: "User", email: "u@test.com", isAdmin: false, isSuperadmin: false },
      role: "reader",
      status: "REVOKED",
    });

    const response = await putAccess(
      new NextRequest(
        `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
        {
          method: "PUT",
          headers: browserMutationHeaders,
          body: JSON.stringify({ role: "reader", extraPermissions: [] }),
        }
      ),
      { params: Promise.resolve({ id: catalogId, userId }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/Cannot update revoked access/),
    });
  });

  it("PUT /api/catalogs/:id/access/:userId returns 404 when catalog is missing", async () => {
    requireAuth.mockResolvedValue("admin-1");
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({
        resolvedUserId: "admin-1",
        isCatalogAdmin: true,
        catalogExists: false,
      })
    );

    const response = await putAccess(
      new NextRequest(
        `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
        {
          method: "PUT",
          headers: browserMutationHeaders,
          body: JSON.stringify({ role: "reader", extraPermissions: [] }),
        }
      ),
      { params: Promise.resolve({ id: catalogId, userId }) }
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Catalog not found",
      code: "NOT_FOUND",
    });
    expect(prisma.catalogAccess.findUnique).not.toHaveBeenCalled();
  });

  it("DELETE /api/catalogs/:id/access/:userId blocks self-revocation", async () => {
    requireAuth.mockResolvedValue(userId);
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({ resolvedUserId: userId, isCatalogAdmin: true })
    );
    prisma.catalogAccess.findUnique.mockResolvedValue({
      role: "reader",
      status: "ACTIVE",
      user: { email: "self@test.com" },
    });

    const response = await deleteAccess(
      new NextRequest(
        `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
        {
          method: "DELETE",
          headers: { Origin: "http://localhost" },
        }
      ),
      { params: Promise.resolve({ id: catalogId, userId }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/Cannot revoke your own access/),
    });
  });

  it("PATCH /api/catalogs/:id/access/:userId rejects restore when access is already active", async () => {
    requireAuth.mockResolvedValue("admin-1");
    resolveCatalogManagementActor.mockResolvedValue(
      makeManagementAccess({ resolvedUserId: "admin-1", isCatalogAdmin: true })
    );
    prisma.catalogAccess.findUnique.mockResolvedValue({
      role: "reader",
      status: "ACTIVE",
      user: { email: "viewer@test.com" },
    });

    const response = await patchAccess(
      new NextRequest(
        `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
        {
          method: "PATCH",
          headers: browserMutationHeaders,
          body: JSON.stringify({ action: "restore" }),
        }
      ),
      { params: Promise.resolve({ id: catalogId, userId }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/already active/i),
    });
  });

  // An admin reaches the catalog without a grant, and these routes also set the
  // account's display name, so no catalog role may act on an admin's account.
  describe("accounts of system admins", () => {
    const requests = {
      POST: () =>
        postAccess(
          new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
            method: "POST",
            headers: browserMutationHeaders,
            body: JSON.stringify({ userId, role: "listener", userName: "Renamed" }),
          }),
          { params: Promise.resolve({ id: catalogId }) }
        ),
      PUT: () =>
        putAccess(
          new NextRequest(`http://localhost/api/catalogs/${catalogId}/access/${userId}`, {
            method: "PUT",
            headers: browserMutationHeaders,
            body: JSON.stringify({ role: "listener", userName: "Renamed" }),
          }),
          { params: Promise.resolve({ id: catalogId, userId }) }
        ),
      PATCH: () =>
        patchAccess(
          new NextRequest(`http://localhost/api/catalogs/${catalogId}/access/${userId}`, {
            method: "PATCH",
            headers: browserMutationHeaders,
            body: JSON.stringify({ action: "restore" }),
          }),
          { params: Promise.resolve({ id: catalogId, userId }) }
        ),
      DELETE: () =>
        deleteAccess(
          new NextRequest(`http://localhost/api/catalogs/${catalogId}/access/${userId}`, {
            method: "DELETE",
            headers: browserMutationHeaders,
          }),
          { params: Promise.resolve({ id: catalogId, userId }) }
        ),
    };

    const setUp = (
      method: keyof typeof requests,
      account: { isAdmin: boolean; isSuperadmin: boolean },
      actor: { role: "host" | "catalog_admin"; systemRole: "USER" | "ADMIN" }
    ) => {
      const isCatalogAdmin = actor.role === "catalog_admin" || actor.systemRole === "ADMIN";
      const access = makeManagementAccess({
        catalogGrant: grantForRole(actor.role),
        isCatalogAdmin,
      });
      requireAuth.mockResolvedValue("owner-1");
      resolveCatalogManagementActor.mockResolvedValue({
        ...access,
        actor: { ...access.actor, systemRole: actor.systemRole },
      });
      prisma.workflowGroup.findUnique.mockResolvedValue({ id: catalogId });
      const user = { id: userId, name: "Admin", email: "admin@test.com", ...account };
      prisma.user.findUnique.mockResolvedValue(user);
      const grant = {
        userId,
        role: "listener",
        extraPermissions: [],
        notes: null,
        status: method === "PATCH" ? "REVOKED" : "ACTIVE",
        user,
      };
      prisma.catalogAccess.findUnique.mockResolvedValue(method === "POST" ? null : grant);
      prisma.catalogAccess.update.mockResolvedValue(grant);
      prisma.catalogAccess.create.mockResolvedValue(grant);
    };

    const methods = Object.keys(requests) as (keyof typeof requests)[];
    const admins = [
      { isAdmin: true, isSuperadmin: false },
      { isAdmin: false, isSuperadmin: true },
    ];
    const roles = ["host", "catalog_admin"] as const;

    it.each(
      methods.flatMap((method) =>
        admins.flatMap((account) => roles.map((role) => ({ method, account, role })))
      )
    )("$method by a $role is refused for $account", async ({ method, account, role }) => {
      setUp(method, account, { role, systemRole: "USER" });

      const response = await requests[method]();

      expect(response.status).toBe(403);
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.catalogAccess.update).not.toHaveBeenCalled();
      expect(prisma.catalogAccess.create).not.toHaveBeenCalled();
    });

    it.each(methods)("%s by a system admin still works", async (method) => {
      setUp(method, admins[1], { role: "host", systemRole: "ADMIN" });

      expect((await requests[method]()).ok).toBe(true);
    });

    it("GET offers no actions on them and does not say why", async () => {
      setUp("PUT", admins[1], { role: "catalog_admin", systemRole: "USER" });
      const grant = (id: string, isSuperadmin: boolean) => ({
        id,
        userId: id,
        role: "listener",
        extraPermissions: [],
        user: { id, name: id, email: `${id}@test.com`, isAdmin: false, isSuperadmin },
      });
      prisma.catalogAccess.findMany.mockResolvedValue([
        grant("admin", true),
        grant("person", false),
      ]);

      const response = await getAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`),
        { params: Promise.resolve({ id: catalogId }) }
      );

      const { accessList } = await response.json();
      expect(accessList).toEqual([
        expect.objectContaining({ id: "admin", canManage: false, canRevoke: false }),
        expect.objectContaining({ id: "person", canManage: true, canRevoke: true }),
      ]);
      expect(accessList[0].user).toEqual({ id: "admin", name: "admin", email: "admin@test.com" });
    });
  });

  describe("happy path - successful operations", () => {
    it("rejects cross-origin access mutations", async () => {
      const response = await postAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
          },
          body: JSON.stringify({ userId, role: "reader" }),
        }),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid request origin",
        code: "FORBIDDEN",
      });
      expect(requireAuth).not.toHaveBeenCalled();
    });

    it("GET /api/catalogs/:id/access returns access list for authorized user", async () => {
      requireAuth.mockResolvedValue("admin-1");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({
          resolvedUserId: "admin-1",
          isCatalogAdmin: true,
        })
      );
      prisma.workflowGroup.findUnique.mockResolvedValue({
        id: catalogId,
        label: "Test Catalog",
      });
      prisma.catalogAccess.findMany.mockResolvedValue([
        {
          id: "access-1",
          userId: "user-1",
          catalogId,
          role: "host",
          extraPermissions: ["download_transcripts"],
          status: "ACTIVE",
          user: { id: "user-1", name: "Owner User", email: "owner@test.com" },
          grantedBy: { id: "admin-1", name: "Admin" },
        },
        {
          id: "access-2",
          userId: "user-2",
          catalogId,
          role: "reader",
          extraPermissions: [],
          status: "ACTIVE",
          user: { id: "user-2", name: "Viewer User", email: "viewer@test.com" },
          grantedBy: { id: "admin-1", name: "Admin" },
        },
      ]);

      const response = await getAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        accessList: [
          expect.objectContaining({ role: "host", canManage: true }),
          expect.objectContaining({ role: "reader", canManage: true }),
        ],
        canManageAccess: true,
        canManageCatalogConfig: true,
        manageableRoles: [
          "listener",
          "reader",
          "corrector",
          "host",
          "curator",
          "catalog_admin",
        ],
      });
    });

    it("GET marks the actor own grant as unmanageable", async () => {
      requireAuth.mockResolvedValue("admin-1");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({
          resolvedUserId: "admin-1",
          isCatalogAdmin: true,
        })
      );
      prisma.workflowGroup.findUnique.mockResolvedValue({
        id: catalogId,
        label: "Test Catalog",
      });
      prisma.catalogAccess.findMany.mockResolvedValue([
        {
          id: "access-self",
          userId: "admin-1",
          catalogId,
          role: "catalog_admin",
          extraPermissions: [],
          status: "ACTIVE",
          user: { id: "admin-1", name: "Admin", email: "admin@test.com" },
          grantedBy: null,
        },
      ]);

      const response = await getAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        accessList: [expect.objectContaining({ canManage: false })],
      });
    });

    it("GET leaves out a person deleted while the list was read", async () => {
      requireAuth.mockResolvedValue("admin-1");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({
          resolvedUserId: "admin-1",
          isCatalogAdmin: true,
        })
      );
      prisma.workflowGroup.findUnique.mockResolvedValue({
        id: catalogId,
        label: "Test Catalog",
      });
      prisma.catalogAccess.findMany.mockResolvedValue([
        {
          id: "access-self",
          userId: "admin-1",
          catalogId,
          role: "catalog_admin",
          extraPermissions: [],
          status: "ACTIVE",
          user: { id: "admin-1", name: "Admin", email: "admin@test.com" },
          grantedBy: null,
        },
        {
          id: "access-gone",
          userId: "user-gone",
          catalogId,
          role: "listener",
          extraPermissions: [],
          status: "ACTIVE",
          user: null,
          grantedBy: null,
        },
      ]);

      const response = await getAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(200);
      const { accessList } = await response.json();
      expect(accessList.map((grant: { id: string }) => grant.id)).toEqual(["access-self"]);
    });

    it("POST /api/catalogs/:id/access creates new access successfully", async () => {
      requireAuth.mockResolvedValue("owner-1");
      resolveCatalogManagementActor.mockResolvedValue(makeManagementAccess());
      prisma.workflowGroup.findUnique.mockResolvedValue({
        id: catalogId,
        label: "Catalog",
      });
      prisma.user.findUnique.mockResolvedValue({
        id: userId,
        name: "New User",
        email: "new@test.com",
      });
      prisma.catalogAccess.findUnique.mockResolvedValue(null);
      prisma.user.update.mockResolvedValue({
        id: userId,
        name: "Updated User",
      });
      prisma.catalogAccess.create.mockResolvedValue({
        id: "new-access",
        userId,
        catalogId,
        status: "ACTIVE",
        grantedById: "owner-1",
        createdAt: new Date(),
        user: { id: userId, name: "New User", email: "new@test.com" },
      });

      const response = await postAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
          method: "POST",
          headers: browserMutationHeaders,
          body: JSON.stringify({
            userId,
            role: "listener",
            extraPermissions: [],
            userName: "Updated User",
          }),
        }),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(201);
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: userId },
        data: { name: "Updated User" },
      });
      await expect(response.json()).resolves.toMatchObject({
        status: "ACTIVE",
      });
    });

    it("POST /api/catalogs/:id/access allows admin to grant OWNER access", async () => {
      requireAuth.mockResolvedValue("admin-1");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({
          resolvedUserId: "admin-1",
          isCatalogAdmin: true,
        })
      );
      prisma.workflowGroup.findUnique.mockResolvedValue({
        id: catalogId,
        label: "Catalog",
      });
      prisma.user.findUnique.mockResolvedValue({
        id: userId,
        name: "New Owner",
        email: "owner@test.com",
      });
      prisma.catalogAccess.findUnique.mockResolvedValue(null);
      prisma.catalogAccess.create.mockResolvedValue({
        id: "new-owner-access",
        userId,
        catalogId,
        status: "ACTIVE",
        grantedById: "admin-1",
        createdAt: new Date(),
        user: { id: userId, name: "New Owner", email: "owner@test.com" },
      });

      const response = await postAccess(
        new NextRequest(`http://localhost/api/catalogs/${catalogId}/access`, {
          method: "POST",
          headers: browserMutationHeaders,
          body: JSON.stringify({ userId, role: "host", extraPermissions: [] }),
        }),
        { params: Promise.resolve({ id: catalogId }) }
      );

      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({
      });
    });

    it("PUT /api/catalogs/:id/access/:userId updates access level successfully", async () => {
      // Both levels are protected, so only an administrator may make this move.
      requireAuth.mockResolvedValue("admin-1");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({
          resolvedUserId: "admin-1",
          isCatalogAdmin: true,
        })
      );
      prisma.catalogAccess.findUnique.mockResolvedValue({
        userId,
        catalogId,
        role: "reader",
        extraPermissions: ["future_permission"],
        status: "ACTIVE",
        user: { id: userId, email: "user@test.com" },
      });
      prisma.catalogAccess.update.mockResolvedValue({
        userId,
        catalogId,
        status: "ACTIVE",
        user: { id: userId, name: "User", email: "user@test.com" },
      });

      const response = await putAccess(
        new NextRequest(
          `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
          {
            method: "PUT",
            headers: browserMutationHeaders,
            body: JSON.stringify({ role: "curator", extraPermissions: [] }),
          }
        ),
        { params: Promise.resolve({ id: catalogId, userId }) }
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
      });
    });

    it("PUT /api/catalogs/:id/access/:userId clears notes when an empty string is submitted", async () => {
      requireAuth.mockResolvedValue("admin-1");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({
          resolvedUserId: "admin-1",
          isCatalogAdmin: true,
        })
      );
      prisma.catalogAccess.findUnique.mockResolvedValue({
        userId,
        catalogId,
        role: "reader",
        extraPermissions: ["future_permission"],
        status: "ACTIVE",
        notes: "keep me",
        user: { id: userId, email: "user@test.com" },
      });
      prisma.catalogAccess.update.mockResolvedValue({
        userId,
        catalogId,
        status: "ACTIVE",
        notes: null,
        user: { id: userId, name: "User", email: "user@test.com" },
      });

      const response = await putAccess(
        new NextRequest(
          `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
          {
            method: "PUT",
            headers: browserMutationHeaders,
            body: JSON.stringify({
              role: "reader",
              extraPermissions: [],
              notes: "",
            }),
          }
        ),
        { params: Promise.resolve({ id: catalogId, userId }) }
      );

      expect(response.status).toBe(200);
      expect(prisma.catalogAccess.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            notes: null,
            extraPermissions: ["future_permission"],
          }),
        })
      );
    });

    it("DELETE /api/catalogs/:id/access/:userId revokes access successfully", async () => {
      const targetUserId = "targetuser12345678901234";
      requireAuth.mockResolvedValue("owner12345678901234567");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({ resolvedUserId: "owner12345678901234567" })
      );
      prisma.catalogAccess.findUnique.mockResolvedValue({
        userId: targetUserId,
        catalogId,
        role: "reader",
        extraPermissions: ["download_audio"],
        status: "ACTIVE",
        user: { id: targetUserId, email: "user@test.com" },
      });
      prisma.catalogAccess.update.mockResolvedValue({
        userId: targetUserId,
        catalogId,
        status: "REVOKED",
      });

      const response = await deleteAccess(
        new NextRequest(
          `http://localhost/api/catalogs/${catalogId}/access/${targetUserId}`,
          {
            method: "DELETE",
            headers: { Origin: "http://localhost" },
          }
        ),
        { params: Promise.resolve({ id: catalogId, userId: targetUserId }) }
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
    });

    it("PATCH /api/catalogs/:id/access/:userId restores revoked access", async () => {
      requireAuth.mockResolvedValue("admin12345678901234567");
      resolveCatalogManagementActor.mockResolvedValue(
        makeManagementAccess({
          resolvedUserId: "admin12345678901234567",
          isCatalogAdmin: true,
        })
      );
      prisma.catalogAccess.findUnique.mockResolvedValue({
        userId,
        catalogId,
        role: "reader",
        status: "REVOKED",
        revokedById: "owner-1",
        revokedAt: new Date(),
        user: { id: userId, email: "restored@test.com" },
      });
      prisma.catalogAccess.update.mockResolvedValue({
        userId,
        catalogId,
        status: "ACTIVE",
        revokedById: null,
        revokedAt: null,
        user: { id: userId, name: "Restored User", email: "restored@test.com" },
      });

      const response = await patchAccess(
        new NextRequest(
          `http://localhost/api/catalogs/${catalogId}/access/${userId}`,
          {
            method: "PATCH",
            headers: browserMutationHeaders,
            body: JSON.stringify({ action: "restore" }),
          }
        ),
        { params: Promise.resolve({ id: catalogId, userId }) }
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        status: "ACTIVE",
      });
    });
  });
});
