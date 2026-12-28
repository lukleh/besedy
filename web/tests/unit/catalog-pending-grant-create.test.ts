import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createPendingCatalogGrant } from "@/lib/admission/catalog-pending-grant-create";
import { PendingAdmissionUnavailableError } from "@/lib/admission/pending-admission-sync";
import { grantForRole } from "@/lib/policy/catalog-permissions";

const CATALOG_ID = "20260101_000000";

vi.mock("@/lib/archive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/archive")>()),
  requireArchive: vi.fn().mockResolvedValue({
    id: "20260101_000000",
    label: "Catalog One",
  }),
}));

vi.mock("@/lib/auth/permissions", () => ({
  requireAuth: vi.fn(),
}));

vi.mock("@/lib/access/catalog-management-route-access", () => ({
  resolveCatalogManagementActor: vi.fn(),
}));

vi.mock("@/lib/audit/logger", () => ({
  logCatalogAccessEvent: vi.fn(),
  logPendingCatalogGrantEvent: vi.fn(),
}));

vi.mock("@/lib/admission/pending-admission-sync", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/admission/pending-admission-sync")
  >()),
  syncPendingAdmissionState: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: {
    workflowGroup: {
      findUnique: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
    pendingCatalogGrant: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<void>) =>
      callback({})
    ),
  },
}));

describe("catalog pending grant create", () => {
  let requireAuth: ReturnType<typeof vi.fn>;
  let resolveCatalogManagementActor: ReturnType<typeof vi.fn>;
  let syncPendingAdmissionState: ReturnType<typeof vi.fn>;
  let prisma: {
    workflowGroup: { findUnique: ReturnType<typeof vi.fn> };
    user: { findUnique: ReturnType<typeof vi.fn> };
    pendingCatalogGrant: { findUnique: ReturnType<typeof vi.fn> };
    $transaction: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    requireAuth = (await import("@/lib/auth/permissions"))
      .requireAuth as ReturnType<typeof vi.fn>;
    resolveCatalogManagementActor = (
      await import("@/lib/access/catalog-management-route-access")
    ).resolveCatalogManagementActor as ReturnType<typeof vi.fn>;
    syncPendingAdmissionState = (
      await import("@/lib/admission/pending-admission-sync")
    ).syncPendingAdmissionState as ReturnType<typeof vi.fn>;
    prisma = (await import("@/lib/db")).default as unknown as typeof prisma;

    requireAuth.mockResolvedValue("owner-1");
    resolveCatalogManagementActor.mockResolvedValue({
      ok: true,
      userId: "owner-1",
      catalogId: CATALOG_ID,
      actor: { isCatalogAdmin: false },
      policyContext: {
        catalogExists: true,
        canEnterPortal: true,
        catalogGrant: grantForRole("host"),
        isCatalogAdmin: false,
      },
    });
    prisma.workflowGroup.findUnique.mockResolvedValue({
      id: CATALOG_ID,
      label: "Catalog",
      isActive: true,
    });
    prisma.user.findUnique.mockResolvedValue(null);
  });

  it("rejects invitations to a foreign source without reading or changing its grants", async () => {
    const foreignCatalogId = "20260102_000000";
    const response = await createPendingCatalogGrant(
      new NextRequest(
        `http://localhost/api/catalogs/${foreignCatalogId}/pending-catalog-grants`,
        {
          method: "POST",
          body: JSON.stringify({
            email: "pending@example.com",
            role: "reader",
          }),
        }
      ),
      foreignCatalogId
    );

    expect(response.status).toBe(404);
    expect(resolveCatalogManagementActor).not.toHaveBeenCalled();
    expect(prisma.workflowGroup.findUnique).not.toHaveBeenCalled();
    expect(prisma.pendingCatalogGrant.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(syncPendingAdmissionState).not.toHaveBeenCalled();
  });

  it("refuses to add a system admin's account on behalf of a catalog role", async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: "admin-1",
      status: "ACTIVE",
      isAdmin: false,
      isSuperadmin: true,
      catalogAccess: [],
    });

    const response = await createPendingCatalogGrant(
      new NextRequest(
        `http://localhost/api/catalogs/${CATALOG_ID}/pending-catalog-grants`,
        {
          method: "POST",
          body: JSON.stringify({ email: "admin@example.com", role: "reader" }),
        }
      ),
      CATALOG_ID
    );

    expect(response.status).toBe(403);
    expect(syncPendingAdmissionState).not.toHaveBeenCalled();
  });

  it("refuses a new invitation to an inactive catalog before writing admission or access", async () => {
    prisma.workflowGroup.findUnique.mockResolvedValue({
      id: CATALOG_ID,
      label: "Old catalog",
      isActive: false,
    });

    const response = await createPendingCatalogGrant(
      new NextRequest(
        `http://localhost/api/catalogs/${CATALOG_ID}/pending-catalog-grants`,
        {
          method: "POST",
          body: JSON.stringify({
            email: "pending@example.com",
            role: "reader",
          }),
        }
      ),
      CATALOG_ID
    );

    expect(response.status).toBe(404);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(syncPendingAdmissionState).not.toHaveBeenCalled();
  });

  // An invitation to an address that already has an account grants directly, so
  // inviting yourself is an access change like any other.
  it("refuses an invitation to the actor's own address", async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: "owner-1",
      status: "ACTIVE",
      catalogAccess: [],
    });

    const response = await createPendingCatalogGrant(
      new NextRequest(
        `http://localhost/api/catalogs/${CATALOG_ID}/pending-catalog-grants`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "owner@example.com",
            role: "listener",
            extraPermissions: [],
          }),
        }
      ),
      CATALOG_ID
    );

    expect(response.status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(syncPendingAdmissionState).not.toHaveBeenCalled();
  });

  it("still invites an address with no account, which cannot be the actor", async () => {
    prisma.pendingCatalogGrant.findUnique.mockResolvedValue(null);

    const response = await createPendingCatalogGrant(
      new NextRequest(
        `http://localhost/api/catalogs/${CATALOG_ID}/pending-catalog-grants`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "newcomer@example.com",
            role: "listener",
            extraPermissions: [],
          }),
        }
      ),
      CATALOG_ID
    );

    expect(response.status).toBe(200);
    expect(syncPendingAdmissionState).toHaveBeenCalled();
  });

  // What signing in leaves behind: a consumed grant that outlives the account.
  describe("for an address whose account was deleted", () => {
    const invite = () =>
      createPendingCatalogGrant(
        new NextRequest(
          `http://localhost/api/catalogs/${CATALOG_ID}/pending-catalog-grants`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "back@example.com", role: "listener" }),
          }
        ),
        CATALOG_ID
      );

    it("invites it again and replaces the grant used before", async () => {
      const used = { role: "reader", extraPermissions: [], status: "CONSUMED" };
      prisma.pendingCatalogGrant.findUnique.mockResolvedValue(used);

      expect((await invite()).status).toBe(200);
      expect(syncPendingAdmissionState).toHaveBeenCalledWith(
        expect.objectContaining({ email: "back@example.com", role: "listener" }),
        expect.objectContaining({ expectedGrant: used }),
        expect.anything()
      );
    });

    it("answers 409 when somebody has signed in with it in the meantime", async () => {
      prisma.pendingCatalogGrant.findUnique.mockResolvedValue(null);
      syncPendingAdmissionState.mockRejectedValueOnce(
        new PendingAdmissionUnavailableError()
      );
      expect((await invite()).status).toBe(409);
    });
  });

  it("blocks owners from reopening revoked pending OWNER grants through create", async () => {
    prisma.pendingCatalogGrant.findUnique.mockResolvedValue({
      role: "host",
      extraPermissions: [],
      status: "REVOKED",
    });

    const response = await createPendingCatalogGrant(
      new NextRequest(
        `http://localhost/api/catalogs/${CATALOG_ID}/pending-catalog-grants`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "pending@example.com",
            // A level the owner may hand out, so the refusal comes from the
            // grant being reopened rather than from the one being assigned.
            role: "listener",
            extraPermissions: [],
          }),
        }
      ),
      CATALOG_ID
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Only catalog administrators can modify this access",
      code: "FORBIDDEN",
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(syncPendingAdmissionState).not.toHaveBeenCalled();
  });
});
