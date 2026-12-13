import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/catalogs/[id]/recordings/[hash]/correction/gaps/route";
import { listGaps, recordGapMark } from "@/lib/correction/gap-service";
import { CorrectionError } from "@/lib/correction/errors";

vi.mock("@/lib/correction/access", () => ({
  requireCorrectionAccess: vi.fn().mockResolvedValue({ userId: "user-1" }),
}));

vi.mock("@/lib/correction/workspace-service", () => ({
  requireActiveWorkspace: vi.fn().mockResolvedValue({ id: "ws-1" }),
}));

vi.mock("@/lib/correction/gap-service", () => ({
  listGaps: vi.fn(),
  recordGapMark: vi.fn(),
}));

const CATALOG_ID = "20261213_120000";
const HASH = "a".repeat(64);
const URL = `http://localhost/api/catalogs/${CATALOG_ID}/recordings/${HASH}/correction/gaps`;
const params = { params: Promise.resolve({ id: CATALOG_ID, hash: HASH }) };

function post(body: unknown) {
  return POST(
    new NextRequest(URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    params
  );
}

beforeEach(() => {
  vi.mocked(listGaps).mockReset().mockResolvedValue([]);
  vi.mocked(recordGapMark).mockReset().mockResolvedValue({
    startSample: 400000,
    mark: { kind: "NOTHING_TO_TRANSCRIBE", actorKey: "user-1", markedAt: new Date("2026-12-13T10:00:00Z") },
    replayed: false,
    changed: true,
  });
});

describe("correction gaps route", () => {
  it("lists the workspace's stretches", async () => {
    const response = await GET(new NextRequest(URL), params);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workspaceId: "ws-1", gaps: [] });
    expect(listGaps).toHaveBeenCalledWith("ws-1");
  });

  it("marks a stretch as the signed-in person", async () => {
    const response = await post({ startSample: 400000, kind: "NOTHING_TO_TRANSCRIBE", idempotencyKey: "k-1" });
    expect(response.status).toBe(200);
    expect(recordGapMark).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      startSample: 400000,
      kind: "NOTHING_TO_TRANSCRIBE",
      idempotencyKey: "k-1",
    });
  });

  it("clears a mark with a null kind", async () => {
    await post({ startSample: 400000, kind: null });
    expect(recordGapMark).toHaveBeenCalledWith(expect.objectContaining({ kind: null, idempotencyKey: null }));
  });

  it("refuses a malformed mark", async () => {
    expect((await post({ startSample: 1.5, kind: "NOTHING_TO_TRANSCRIBE" })).status).toBe(400);
    expect((await post({ startSample: 0, kind: "SILENCE" })).status).toBe(400);
    expect((await post({ startSample: 0 })).status).toBe(400);
    expect((await post({ startSample: 0, kind: null, userId: "user-2" })).status).toBe(400);
    expect(recordGapMark).not.toHaveBeenCalled();
  });

  it("answers 404 for a start that is no stretch", async () => {
    vi.mocked(recordGapMark).mockRejectedValue(new CorrectionError("GAP_NOT_FOUND", "No stretch"));
    expect((await post({ startSample: 1, kind: "SPEECH_MISSING" })).status).toBe(404);
  });
});
