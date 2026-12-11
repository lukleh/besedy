import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as prepare } from "@/app/api/internal/correction/prepare/route";
import { CorrectionError } from "@/lib/correction/errors";
import { startWorkspace } from "@/lib/correction/workspace-service";

vi.mock("@/lib/db", () => ({
  default: { workflowGroup: { findUnique: vi.fn() } },
}));
vi.mock("@/lib/correction/workspace-service", () => ({ startWorkspace: vi.fn() }));
vi.mock("@/lib/paths", () => ({
  resolveTranscriptsPath: (catalogId: string) => `/data/transcripts_${catalogId}`,
}));

const CATALOG_ID = "20260201_120000";
const AUDIO_HASH = "a".repeat(64);
const SOURCE = "remote-engine/model-1@lang-cs";
const BODY = { catalogId: CATALOG_ID, audioHash: AUDIO_HASH, sourceBackend: SOURCE };
const originalEnv = process.env;
const start = vi.mocked(startWorkspace);

function call(body: unknown, token: string | null = "job-secret") {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return prepare(
    new NextRequest("http://localhost/api/internal/correction/prepare", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    })
  );
}

describe("internal correction prepare route", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, BESEDY_JOB_SERVICE_SECRET: "job-secret" };
    vi.stubEnv("BESEDY_ARCHIVE_ID", CATALOG_ID);
    const prisma = (await import("@/lib/db")).default as unknown as {
      workflowGroup: { findUnique: ReturnType<typeof vi.fn> };
    };
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: CATALOG_ID, isActive: true });
    start.mockResolvedValue({ id: "workspace-1" } as never);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("refuses a request without the job service secret", async () => {
    for (const token of ["wrong-secret", null]) {
      const response = await call(BODY, token);

      expect(response.status).toBe(401);
    }
    expect(start).not.toHaveBeenCalled();
  });

  it("starts from the named source with no person and no replacement", async () => {
    const response = await call(BODY);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ workspace: { id: "workspace-1" } });
    expect(start).toHaveBeenCalledWith({
      catalogId: CATALOG_ID,
      audioHash: AUDIO_HASH,
      transcriptsPath: `/data/transcripts_${CATALOG_ID}`,
      userId: null,
      sourceBackend: SOURCE,
      replaceExisting: null,
    });
  });

  it("passes a trimmed archive reason as the replacement", async () => {
    await call({ ...BODY, archiveReason: "  Prepared on another transcript  " });

    expect(start.mock.calls[0][0].replaceExisting).toEqual({
      reason: "Prepared on another transcript",
      includingHumanWork: false,
    });
  });

  it("replaces a workspace that holds human work only when asked to", async () => {
    await call({ ...BODY, archiveReason: "Switching source", archiveHumanWork: true });

    expect(start.mock.calls[0][0].replaceExisting).toEqual({
      reason: "Switching source",
      includingHumanWork: true,
    });
  });

  it("rejects a malformed body before anything starts", async () => {
    const bad = [
      { ...BODY, archiveReason: "   " },
      { ...BODY, archiveReason: "" },
      { ...BODY, sourceBackend: "x" },
      { ...BODY, audioHash: "abc" },
      { ...BODY, userId: "someone" },
      { ...BODY, archiveHumanWork: true },
      { catalogId: CATALOG_ID, audioHash: AUDIO_HASH },
    ];
    for (const body of bad) {
      expect((await call(body)).status).toBe(400);
    }
    expect(start).not.toHaveBeenCalled();
  });

  it("answers 404 for a catalog other than the configured one", async () => {
    const response = await call({ ...BODY, catalogId: "20250101_000000" });

    expect(response.status).toBe(404);
    expect(start).not.toHaveBeenCalled();
  });

  it("reports a refused start with the correction error's status and code", async () => {
    start.mockRejectedValue(
      new CorrectionError("WORKSPACE_EXISTS", "Correction has already been started for this recording")
    );

    const response = await call(BODY);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "WORKSPACE_EXISTS" });
  });
});
