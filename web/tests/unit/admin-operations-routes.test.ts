import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getHistory } from "@/app/api/admin/audit/route";
import { GET as getClientErrors } from "@/app/api/admin/client-errors/route";
import { GET as getMcpUsage } from "@/app/api/admin/mcp-usage/route";
import { AuditAction } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({ canAccessAdmin: true, queryRaw: vi.fn(), findMany: vi.fn() }));

vi.mock("@/lib/auth/permissions", async (original) => ({
  ...(await original<typeof import("@/lib/auth/permissions")>()),
  requireAuth: async () => "u1",
}));
vi.mock("@/lib/access/capabilities", () => ({
  getAdminCapability: async () => ({ canAccessAdmin: mocks.canAccessAdmin }),
}));
vi.mock("@/lib/db", () => {
  const nothing = { findMany: async () => [], groupBy: async () => [] };
  return {
    default: {
      $queryRaw: mocks.queryRaw,
      auditLog: { findMany: mocks.findMany },
      user: nothing,
      catalogEvent: nothing,
      catalogEventRecording: nothing,
      audioMetadata: nothing,
      recordingIntake: nothing,
      webDeployLog: nothing,
    },
  };
});

const get = (query = "") => getHistory(new NextRequest(`http://localhost/api/admin/audit${query}`));

/** The actions the database was asked for, or asked to leave out. */
async function askedActions(query: string) {
  mocks.queryRaw.mockClear();
  expect((await get(query)).status).toBe(200);
  const sql = mocks.queryRaw.mock.calls[0][0] as Prisma.Sql;
  return { actions: sql.values[0], leavesOut: sql.sql.includes("action <> ALL") };
}

describe("the APIs of the Operations page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canAccessAdmin = true;
    mocks.queryRaw.mockResolvedValue([]);
    mocks.findMany.mockResolvedValue([]);
  });

  it.each([
    ["history", () => get()],
    ["client errors", getClientErrors],
    ["AI connections", getMcpUsage],
  ])("%s: only a system administrator gets any data", async (_, call) => {
    expect((await call()).status).toBe(200);
    expect(mocks.queryRaw).toHaveBeenCalledOnce();

    mocks.queryRaw.mockClear();
    mocks.canAccessAdmin = false;
    const refused = await call();
    expect(refused.status).toBe(403);
    expect(Object.keys(await refused.json())).toEqual(["error"]);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("shows changes and refused sign-ins, and leaves out signing in and reading", async () => {
    const { actions, leavesOut } = await askedActions("");
    expect(leavesOut).toBe(true);
    const shown = Object.values(AuditAction).filter((action) => !(actions as string[]).includes(action));
    expect(shown).toEqual(
      expect.arrayContaining([
        "LOGIN_FAILED",
        "USER_DELETED",
        "CATALOG_ACCESS_UPDATED",
        "TRANSCRIPT_PUBLISHED",
        "RECORDING_INGEST_REQUESTED",
      ])
    );
    for (const action of ["LOGIN", "AUDIO_STREAMED", "TRANSCRIPT_VIEWED", "ACCESS_DENIED"]) {
      expect(shown).not.toContain(action);
    }
  });

  it("leaves out only the played pieces of audio when everything is asked for", async () => {
    expect(await askedActions("?all=1")).toEqual({ actions: ["AUDIO_STREAMED"], leavesOut: true });
  });

  it("answers for the actions it was asked for, also those it normally leaves out", async () => {
    expect(await askedActions("?action=METADATA_UPDATED,AUDIO_STREAMED,toString")).toEqual({
      actions: ["METADATA_UPDATED", "AUDIO_STREAMED"],
      leavesOut: false,
    });
  });

  it("fails as a whole when an entry cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.queryRaw.mockResolvedValue([{ id: "broken" }]);
    mocks.findMany.mockResolvedValue([{ id: "broken", details: {} }]);
    expect((await get()).status).toBe(500);
    error.mockRestore();
  });
});
