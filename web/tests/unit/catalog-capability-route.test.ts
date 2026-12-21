import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/catalogs/[id]/capability/route";
import { grantForRole } from "@/lib/policy/catalog-permissions";

vi.mock("@/lib/auth/permissions", () => ({
  requireAuth: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: {} }));

vi.mock("@/lib/access/capabilities", () => ({
  getCatalogCapability: vi.fn(),
}));

vi.mock("@/lib/catalog/resolve-group", () => ({
  findActiveCatalog: vi.fn(),
}));

describe("catalog capability route", () => {
  let requireAuth: ReturnType<typeof vi.fn>;
  let getCatalogCapability: ReturnType<typeof vi.fn>;
  let findActiveCatalog: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    requireAuth = (await import("@/lib/auth/permissions")).requireAuth as ReturnType<
      typeof vi.fn
    >;
    getCatalogCapability = (
      await import("@/lib/access/capabilities")
    ).getCatalogCapability as ReturnType<typeof vi.fn>;
    findActiveCatalog = (await import("@/lib/catalog/resolve-group"))
      .findActiveCatalog as ReturnType<typeof vi.fn>;
    findActiveCatalog.mockResolvedValue({ id: "20260201_120000" });
  });

  it("returns 404 when catalog does not exist", async () => {
    requireAuth.mockResolvedValue("user-1");
    getCatalogCapability.mockResolvedValue({
      catalogExists: false,
      hasAccess: false,
      canManageAccess: false,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/catalogs/20260201_120000/capability"),
      {
        params: Promise.resolve({ id: "20260201_120000" }),
      }
    );

    expect(response.status).toBe(404);
  });

  it("returns 404 when the catalog exists but the user has no access", async () => {
    requireAuth.mockResolvedValue("user-1");
    getCatalogCapability.mockResolvedValue({
      catalogExists: true,
      hasAccess: false,
      canManageAccess: false,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/catalogs/20260201_120000/capability"),
      {
        params: Promise.resolve({ id: "20260201_120000" }),
      }
    );

    expect(response.status).toBe(404);
  });

  it("returns lightweight capability flags for authorized users", async () => {
    requireAuth.mockResolvedValue("user-1");
    getCatalogCapability.mockResolvedValue({
      catalogExists: true,
      hasAccess: true,
      canManageAccess: true,
      canCorrectTranscripts: true,
      canPublishTranscript: false,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/catalogs/20260201_120000/capability"),
      {
        params: Promise.resolve({ id: "20260201_120000" }),
      }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      canAccessSettings: true,
      canViewCorrectionOverview: true,
    });
    expect(getCatalogCapability).toHaveBeenCalledWith(
      "20260201_120000",
      "user-1",
      { activeCatalogOnly: false }
    );
  });

  // The answer is worked out from real grants, by the rule the page itself uses.
  it.each([
    ["curator", true],
    ["host", true],
    ["corrector", false],
    ["listener", false],
  ] as const)("tells a %s whether Manage catalog opens: %s", async (role, expected) => {
    const { buildCatalogCapability } = await vi.importActual<
      typeof import("@/lib/access/capabilities")
    >("@/lib/access/capabilities");
    requireAuth.mockResolvedValue("user-1");
    getCatalogCapability.mockResolvedValue(
      buildCatalogCapability(
        { userId: "user-1", isAuthenticated: true, userStatus: "ACTIVE", canEnterPortal: true },
        "20260201_120000",
        true,
        grantForRole(role),
        false
      )
    );

    const response = await GET(
      new NextRequest("http://localhost/api/catalogs/20260201_120000/capability"),
      { params: Promise.resolve({ id: "20260201_120000" }) }
    );

    await expect(response.json()).resolves.toMatchObject({ canAccessSettings: expected });
  });

  it("follows the correction page, which publishing alone does not open", async () => {
    requireAuth.mockResolvedValue("user-1");
    getCatalogCapability.mockResolvedValue({
      catalogExists: true,
      hasAccess: true,
      canManageAccess: false,
      canCorrectTranscripts: false,
      canPublishTranscript: true,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/catalogs/20260201_120000/capability"),
      { params: Promise.resolve({ id: "20260201_120000" }) }
    );

    await expect(response.json()).resolves.toMatchObject({ canViewCorrectionOverview: false });
  });

  it("keeps the correction overview from everybody else", async () => {
    requireAuth.mockResolvedValue("user-1");
    getCatalogCapability.mockResolvedValue({
      catalogExists: true,
      hasAccess: true,
      canManageAccess: false,
      canCorrectTranscripts: false,
      canPublishTranscript: false,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/catalogs/20260201_120000/capability"),
      { params: Promise.resolve({ id: "20260201_120000" }) }
    );

    await expect(response.json()).resolves.toMatchObject({ canViewCorrectionOverview: false });
  });

  // The overview serves active catalogs only; a link to it from an inactive
  // one would open a page that answers 404.
  it("does not offer the correction overview for an inactive catalog", async () => {
    requireAuth.mockResolvedValue("user-1");
    findActiveCatalog.mockResolvedValue(null);
    getCatalogCapability.mockResolvedValue({
      catalogExists: true,
      hasAccess: true,
      canManageAccess: true,
      canCorrectTranscripts: true,
      canPublishTranscript: true,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/catalogs/20260201_120000/capability"),
      { params: Promise.resolve({ id: "20260201_120000" }) }
    );

    await expect(response.json()).resolves.toMatchObject({
      canAccessSettings: true,
      canViewCorrectionOverview: false,
    });
  });
});
