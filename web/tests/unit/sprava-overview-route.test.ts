import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/catalogs/[id]/sprava-overview/route";
import { buildCatalogCapability } from "@/lib/access/capabilities";
import { grantForRole } from "@/lib/policy/catalog-permissions";

const ID = "20260101_120000";
const mocks = vi.hoisted(() => ({
  admin: vi.fn(),
  catalog: vi.fn(),
  correction: vi.fn(),
  health: vi.fn(),
  sync: vi.fn(),
  sql: vi.fn(),
  intake: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: { $queryRaw: mocks.sql, catalogSyncState: { findFirst: mocks.sync }, recordingIntake: { findFirst: mocks.intake } },
}));
vi.mock("@/lib/auth/permissions", async (original) => ({
  ...(await original<typeof import("@/lib/auth/permissions")>()),
  requireAuth: vi.fn(async () => "u1"),
}));
vi.mock("@/lib/access/capabilities", async (original) => ({
  ...(await original<typeof import("@/lib/access/capabilities")>()),
  getAdminCapability: mocks.admin,
  getCatalogCapability: mocks.catalog,
}));
vi.mock("@/lib/correction/overview", () => ({ loadCorrectionOverview: mocks.correction }));
vi.mock("@/lib/catalog-events/health", () => ({ getEventCatalogHealth: mocks.health }));

const at = new Date("2026-12-27T10:00:00Z");
const recording = { locationName: "Brno", dateYear: 2026, dateMonth: 11, dateDay: 3 };

function signIn(role: Parameters<typeof grantForRole>[0], isSystemAdmin = false) {
  mocks.admin.mockResolvedValue({ canAccessAdmin: isSystemAdmin });
  mocks.catalog.mockResolvedValue(
    buildCatalogCapability(
      { userId: "u1", isAuthenticated: true, userStatus: "ACTIVE", canEnterPortal: true },
      ID,
      true,
      grantForRole(role),
      role === "catalog_admin"
    )
  );
}

const get = () => GET(new NextRequest(`http://localhost/x`), { params: Promise.resolve({ id: ID }) });

describe("overview route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sync.mockResolvedValue({ lastSuccessfulAt: at });
    mocks.health.mockResolvedValue({ unassignedRecordings: 6 });
    mocks.intake.mockResolvedValue({ originalFilename: "a.wav", updatedAt: at });
    mocks.correction.mockResolvedValue({
      workspaces: [
        { work: "done", reader: "unpublished", recording },
        { work: "in_progress", reader: "unpublished", recording },
        { work: "done", reader: "current", recording },
      ],
    });
    // Everything has something to say, so a row is missing only when it is not sent.
    mocks.sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes("generate_series")) return [{ week: "2026-12-21", people: 4 }];
      if (sql.includes("recording_intake")) return [{ id: "i1" }];
      if (sql.includes("LOGIN_FAILED")) return [{ email: "jana@example.com", at }];
      if (sql.includes("client_error_report")) return [{ people: 2, message: "x is undefined", at }];
      throw new Error(`Unexpected query: ${sql}`);
    });
  });

  it.each([
    ["curator", false, ["readyTranscripts", "unassignedRecordings"]],
    ["catalog_admin", false, ["readyTranscripts", "unassignedRecordings", "refusedSignIn"]],
    [
      "catalog_admin",
      true,
      ["failedUploads", "failedSync", "readyTranscripts", "unassignedRecordings", "refusedSignIn", "appErrors"],
    ],
  ] as const)("sends a %s (system admin: %s) only what they can act on", async (role, isSystemAdmin, kinds) => {
    signIn(role, isSystemAdmin);
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.todo.map((item: { kind: string }) => item.kind)).toEqual(kinds);
    expect(body.listeners).toEqual([{ week: "2026-12-21", people: 4 }]);
    // One of the three is finished and not published yet.
    expect(body.todo.find((item: { kind: string }) => item.kind === "readyTranscripts").count).toBe(1);
  });

  it.each(["host", "corrector", "reader", "listener"] as const)("refuses a %s without reading anything", async (role) => {
    signIn(role);
    expect((await get()).status).toBe(403);
    expect(mocks.sql).not.toHaveBeenCalled();
    expect(mocks.correction).not.toHaveBeenCalled();
  });

  it("fails as a whole when one part cannot be read", async () => {
    signIn("catalog_admin", true);
    mocks.health.mockRejectedValue(new Error("database is away"));
    expect((await get()).status).toBe(500);
  });
});
