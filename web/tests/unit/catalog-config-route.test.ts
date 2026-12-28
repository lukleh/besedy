import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { PUT } from "@/app/api/catalogs/[id]/route";
import { canManageCatalogConfiguration } from "@/lib/policy/catalog";

vi.mock("@/lib/auth/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/permissions")>()),
  requireAuth: vi.fn(),
}));

vi.mock("@/lib/access/catalog-management-route-access", () => ({
  requireCatalogManagementAccess: vi.fn(),
}));

vi.mock("@/lib/audit/logger", () => ({
  logCatalogLifecycleEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: {
    workflowGroup: { findUnique: vi.fn(), update: vi.fn() },
  },
}));

const catalogId = "20260201_120000";
const browserMutationHeaders = {
  "Content-Type": "application/json",
  Origin: "http://localhost",
};

function makeAccess(
  userId = "admin-1",
  systemRole: "ADMIN" | "SUPERADMIN" | "USER" = "ADMIN"
) {
  // System admins reach the catalog without a grant; anyone else here holds a
  // stored catalog_admin grant on it.
  const catalogGrant =
    systemRole === "USER" ? { role: "catalog_admin", extras: [] } : null;
  return {
    ok: true as const,
    userId,
    catalogId,
    actor: {
      userId,
      systemRole,
      catalogExists: true,
      canEnterPortal: true,
      catalogGrant,
      isCatalogAdmin: true,
    },
    policyContext: {
      catalogExists: true,
      canEnterPortal: true,
      catalogGrant,
      isCatalogAdmin: true,
    },
  };
}

const storedCatalog = {
  id: catalogId,
  label: "Old Catalog",
  archivedCatalogPath: "/data/a/archived.csv",
  metadataCatalogPath: "/data/a/metadata.csv",
  duplicatesCatalogPath: null,
  transcriptsPath: "/data/a/transcripts",
  isActive: true,
};

function putCatalog(body: unknown) {
  return PUT(
    new NextRequest(`http://localhost/api/catalogs/${catalogId}`, {
      method: "PUT",
      headers: browserMutationHeaders,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: catalogId }) }
  );
}

describe("catalog config route", () => {
  let requireAuth: ReturnType<typeof vi.fn>;
  let requireCatalogManagementAccess: ReturnType<typeof vi.fn>;
  let logCatalogLifecycleEvent: ReturnType<typeof vi.fn>;
  let prisma: {
    workflowGroup: {
      findUnique: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    requireAuth = (await import("@/lib/auth/permissions")).requireAuth as ReturnType<
      typeof vi.fn
    >;
    requireCatalogManagementAccess = (
      await import("@/lib/access/catalog-management-route-access")
    ).requireCatalogManagementAccess as ReturnType<typeof vi.fn>;
    const logger = await import("@/lib/audit/logger");
    logCatalogLifecycleEvent = logger.logCatalogLifecycleEvent as ReturnType<
      typeof vi.fn
    >;
    prisma = (await import("@/lib/db")).default as unknown as typeof prisma;
    prisma.workflowGroup.update.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        ...storedCatalog,
        ...data,
      })
    );
  });

  it("returns the policy denial response and writes nothing", async () => {
    requireAuth.mockResolvedValue("reader-1");
    requireCatalogManagementAccess.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Denied", code: "FORBIDDEN" }, { status: 403 }),
    });

    const response = await putCatalog({ label: "New" });

    expect(response.status).toBe(403);
    expect(prisma.workflowGroup.update).not.toHaveBeenCalled();
    expect(requireCatalogManagementAccess).toHaveBeenCalledWith(
      catalogId,
      expect.objectContaining({ userId: "reader-1", authorize: canManageCatalogConfiguration })
    );
  });

  it("logs catalog updates with the actor resolved through catalog policy access", async () => {
    requireAuth.mockResolvedValue("admin-2");
    requireCatalogManagementAccess.mockResolvedValue(makeAccess("admin-2"));
    prisma.workflowGroup.findUnique.mockResolvedValue(storedCatalog);

    const response = await putCatalog({ label: "New Catalog" });

    expect(response.status).toBe(200);
    expect(logCatalogLifecycleEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "admin-2",
        action: "CATALOG_UPDATED",
        catalogId,
        details: {
          changes: {
            label: {
              from: "Old Catalog",
              to: "New Catalog",
            },
          },
        },
      })
    );
  });

  it.each(["USER", "SUPERADMIN"] as const)("renames for a %s and answers without paths", async (role) => {
    requireAuth.mockResolvedValue("u1");
    requireCatalogManagementAccess.mockResolvedValue(makeAccess("u1", role));
    prisma.workflowGroup.findUnique.mockResolvedValue(storedCatalog);

    const response = await putCatalog({ label: "Renamed" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: catalogId, label: "Renamed" });
    expect(prisma.workflowGroup.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: catalogId }, data: { label: "Renamed" } })
    );
  });

  it("neither writes nor logs an unchanged name", async () => {
    requireAuth.mockResolvedValue("u1");
    requireCatalogManagementAccess.mockResolvedValue(makeAccess("u1"));
    prisma.workflowGroup.findUnique.mockResolvedValue(storedCatalog);

    expect((await putCatalog({ label: storedCatalog.label })).status).toBe(200);
    expect(prisma.workflowGroup.update).not.toHaveBeenCalled();
    expect(logCatalogLifecycleEvent).not.toHaveBeenCalled();
  });

  it("does not log a rename whose database write failed", async () => {
    requireAuth.mockResolvedValue("admin-6");
    requireCatalogManagementAccess.mockResolvedValue(makeAccess("admin-6"));
    prisma.workflowGroup.findUnique.mockResolvedValue(storedCatalog);
    prisma.workflowGroup.update.mockRejectedValueOnce(new Error("write failed"));

    const response = await putCatalog({ label: "Renamed" });

    expect(response.status).toBe(500);
    expect(logCatalogLifecycleEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown field", { label: "x", description: "not a catalog field" }],
    ["a retired default selection", { isDefault: true }],
    ["a retired deactivation flag", { isActive: false }],
    ["a changed path, even with a name", { label: "x", archivedCatalogPath: "/data/b/archived.csv" }],
    ["a metadata path", { metadataCatalogPath: "/data/b/metadata.csv" }],
    ["a duplicates path", { duplicatesCatalogPath: "/data/b/duplicates.csv" }],
    ["a transcript path", { transcriptsPath: "/elsewhere" }],
    ["no name", {}],
    ["an overlong label", { label: "x".repeat(101) }],
    ["a non-object body", ["label"]],
    ["invalid JSON", "{label:"],
  ])("rejects %s", async (_name, body) => {
    requireAuth.mockResolvedValue("admin-7");
    requireCatalogManagementAccess.mockResolvedValue(makeAccess("admin-7"));

    const response = await putCatalog(body);

    expect(response.status).toBe(400);
    expect(prisma.workflowGroup.findUnique).not.toHaveBeenCalled();
  });

  it("rejects cross-origin catalog config updates", async () => {
    const response = await PUT(
      new NextRequest(`http://localhost/api/catalogs/${catalogId}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ label: "New Catalog" }),
      }),
      { params: Promise.resolve({ id: catalogId }) }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid request origin",
      code: "FORBIDDEN",
    });
    expect(requireAuth).not.toHaveBeenCalled();
    expect(requireCatalogManagementAccess).not.toHaveBeenCalled();
  });
});
