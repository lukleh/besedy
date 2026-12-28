import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCatalogCapability } from "@/lib/access/capabilities";
import { AuthError } from "@/lib/auth/permissions";
import { grantForRole } from "@/lib/policy/catalog-permissions";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), catalog: vi.fn(), load: vi.fn() }));

vi.mock("@/lib/auth/permissions", async (original) => ({
  ...(await original<typeof import("@/lib/auth/permissions")>()),
  requireAuth: mocks.auth,
}));
vi.mock("@/lib/access/capabilities", async (original) => ({
  ...(await original<typeof import("@/lib/access/capabilities")>()),
  getCatalogCapability: mocks.catalog,
}));
vi.mock("@/lib/correction/admin-overview", () => ({ loadCorrectionAdminOverview: mocks.load }));

import { GET } from "@/app/api/catalogs/[id]/correction/progress/route";

const CATALOG_ID = "20251225_120000";
const get = (id = CATALOG_ID) =>
  GET(new NextRequest(`http://localhost/api/catalogs/${id}/correction/progress`), {
    params: Promise.resolve({ id }),
  });

/** Signs in somebody with a real grant, so the answer comes from the real policy. */
function signIn(role: Parameters<typeof grantForRole>[0] | null) {
  mocks.catalog.mockResolvedValue(
    buildCatalogCapability(
      { userId: "u1", isAuthenticated: true, userStatus: "ACTIVE", canEnterPortal: true },
      CATALOG_ID,
      true,
      role && grantForRole(role),
      role === "catalog_admin"
    )
  );
}

describe("progress of transcript checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue("u1");
    mocks.load.mockResolvedValue({ people: [] });
  });

  it.each([
    ["host", false],
    ["curator", true],
    ["catalog_admin", true],
  ] as const)("answers a %s, with unreleased material: %s", async (role, canSeeUnreleased) => {
    signIn(role);
    const response = await get();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ catalogId: CATALOG_ID, people: [] });
    expect(mocks.load).toHaveBeenCalledWith({ catalogId: CATALOG_ID, actorKey: "u1", canSeeUnreleased });
  });

  it.each([
    ["corrector", 403],
    ["reader", 403],
    ["listener", 403],
    [null, 404],
  ] as const)("refuses a %s before reading anything", async (role, status) => {
    signIn(role);
    expect((await get()).status).toBe(status);
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("refuses somebody who is not signed in", async () => {
    mocks.auth.mockRejectedValue(new AuthError("Unauthorized", 401));
    expect((await get()).status).toBe(401);
    expect(mocks.load).not.toHaveBeenCalled();
  });
});
