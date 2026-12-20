import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as completeIngest } from "@/app/api/internal/ingest/[intakeId]/complete/route";

vi.mock("@/lib/config", () => ({
  getUploadsDir: () => "/data/uploads",
}));

vi.mock("@/lib/jobs-api/server", () => ({
  fetchJobsApi: vi.fn(),
  JobsApiConfigurationError: class JobsApiConfigurationError extends Error {},
  JobsApiError: class JobsApiError extends Error {},
}));

vi.mock("@/lib/catalog-sync", () => ({
  syncCatalogGroup: vi.fn(),
}));

vi.mock("@/lib/ingest/event", () => ({
  assignIntakeEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: {
    workflowGroup: { findUnique: vi.fn() },
    recordingIntake: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    catalogEventRecording: { findUnique: vi.fn() },
  },
}));

const CATALOG_ID = "20260201_120000";
const INTAKE_ID = "cmf9abcdefghijklmnopqrstu";
const HASH = "b".repeat(64);
const originalEnv = process.env;

function request(body: unknown, token: string | null = "job-secret") {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return new NextRequest(`http://localhost/api/internal/ingest/${INTAKE_ID}/complete`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function row(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-09-08T10:00:00Z");
  return {
    id: INTAKE_ID,
    workflowGroupId: CATALOG_ID,
    requestedById: "admin-1",
    originalFilename: "talk.mp3",
    storedFilename: "source.mp3",
    mimeType: null,
    expectedSizeBytes: BigInt(10),
    receivedBytes: BigInt(10),
    receivedChunks: 1,
    status: "RUNNING",
    jobId: "6f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b",
    audioHash: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    workflowGroup: { label: "Main" },
    requestedBy: { id: "admin-1", name: "Admin", email: null },
    ...overrides,
  };
}

describe("internal ingest completion route", () => {
  let syncCatalogGroup: ReturnType<typeof vi.fn>;
  let assignIntakeEvent: ReturnType<typeof vi.fn>;
  let prisma: {
    workflowGroup: { findUnique: ReturnType<typeof vi.fn> };
    recordingIntake: {
      findUnique: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      findUniqueOrThrow: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, BESEDY_JOB_SERVICE_SECRET: "job-secret" };
    vi.stubEnv('BESEDY_ARCHIVE_ID', CATALOG_ID);
    syncCatalogGroup = (await import("@/lib/catalog-sync")).syncCatalogGroup as ReturnType<
      typeof vi.fn
    >;
    assignIntakeEvent = (await import("@/lib/ingest/event")).assignIntakeEvent as ReturnType<
      typeof vi.fn
    >;
    assignIntakeEvent.mockResolvedValue({ eventId: null, errorCode: null, errorMessage: null });
    prisma = (await import("@/lib/db")).default as unknown as typeof prisma;
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: CATALOG_ID, isActive: true });
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("rejects a missing or wrong bearer token", async () => {
    const missing = await completeIngest(request({ status: "FAILED" }, null), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    const wrong = await completeIngest(request({ status: "FAILED" }, "nope"), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(prisma.recordingIntake.findUnique).not.toHaveBeenCalled();
  });

  it("completes even when polling advances the queued intake while syncing", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row({ status: "QUEUED", removalOperationId: null }));
    syncCatalogGroup.mockResolvedValue({ status: "success" });
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({ status: "SUCCEEDED", audioHash: HASH }));
    const response = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(response.status).toBe(200);
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: INTAKE_ID, removalOperationId: null, status: { in: ["QUEUED", "RUNNING"] } },
    }));
  });

  it.each(["SUCCEEDED", "REMOVING"])("acknowledges a concurrent %s transition", async (status) => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 0 });
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({
      status,
      audioHash: HASH,
      removalOperationId: status === "REMOVING" ? "6f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b" : null,
    }));
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: CATALOG_ID, isActive: true, ingestPostCommand: "publish" });
    syncCatalogGroup.mockResolvedValue({ status: "success" });
    const response = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      alreadyFinal: true, intake: { status }, postIngestCommand: status === "SUCCEEDED" ? "publish" : null,
    });
  });

  it("marks success and re-syncs the catalog projection", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: "SUCCEEDED", audioHash: HASH, finishedAt: new Date() })
    );
    syncCatalogGroup.mockResolvedValue({
      groupId: CATALOG_ID,
      status: "success",
      changedSources: ["metadata"],
      rowCounts: { metadata: 12 },
    });

    const response = await completeIngest(
      request({ status: "SUCCEEDED", audioHash: HASH.toUpperCase() }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) }
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      alreadyFinal: false,
      intake: { status: "SUCCEEDED", audioHash: HASH },
      sync: { status: "success" },
    });
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SUCCEEDED", audioHash: HASH }),
      })
    );
    expect(syncCatalogGroup).toHaveBeenCalledWith(CATALOG_ID);
  });

  it("assigns the event after the sync and stores it on the intake", async () => {
    const intake = row({ locationId: 7, dateYear: 2026, dateMonth: 11, dateDay: 17 });
    prisma.recordingIntake.findUnique.mockResolvedValue(intake);
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: "SUCCEEDED", audioHash: HASH, eventId: 42 })
    );
    syncCatalogGroup.mockResolvedValue({ groupId: CATALOG_ID, status: "success" });
    assignIntakeEvent.mockResolvedValue({ eventId: 42, errorCode: null, errorMessage: null });

    const response = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ intake: { eventId: 42 } });
    expect(assignIntakeEvent).toHaveBeenCalledWith(intake, HASH);
    expect(syncCatalogGroup.mock.invocationCallOrder[0]).toBeLessThan(
      assignIntakeEvent.mock.invocationCallOrder[0]
    );
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SUCCEEDED", eventId: 42, errorCode: null }),
      })
    );
  });

  it("keeps SUCCEEDED and reports why no event was assigned", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row({ locationId: 7, dateYear: 2026 }));
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({ status: "SUCCEEDED", audioHash: HASH }));
    syncCatalogGroup.mockResolvedValue({ groupId: CATALOG_ID, status: "success" });
    assignIntakeEvent.mockResolvedValue({
      eventId: null,
      errorCode: "event_exists",
      errorMessage: "Events already cover this place and date: A.",
    });

    await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });

    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "SUCCEEDED",
          eventId: null,
          errorCode: "event_exists",
          errorMessage: "Events already cover this place and date: A.",
        }),
      })
    );
  });

  it("gives post-ingest commands only an event this recording created", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    syncCatalogGroup.mockResolvedValue({ groupId: CATALOG_ID, status: "success" });
    const recordings = (prisma as unknown as {
      catalogEventRecording: { findUnique: ReturnType<typeof vi.fn> };
    }).catalogEventRecording;

    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: "SUCCEEDED", audioHash: HASH, eventId: 42 })
    );
    recordings.findUnique.mockResolvedValue({ eventId: 42, isPrimary: true });
    const created = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(await created.json()).toMatchObject({ postIngestEventId: 42 });

    recordings.findUnique.mockResolvedValue({ eventId: 42, isPrimary: false });
    const joined = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(await joined.json()).toMatchObject({ postIngestEventId: null });
  });

  it("returns the archive's post-ingest command for a success, also when replayed", async () => {
    prisma.workflowGroup.findUnique.mockResolvedValue({
      id: CATALOG_ID,
      isActive: true,
      ingestPostCommand: "/hook {event_id}",
    });
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({ status: "SUCCEEDED", audioHash: HASH }));
    syncCatalogGroup.mockResolvedValue({ groupId: CATALOG_ID, status: "success" });

    const succeeded = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(await succeeded.json()).toMatchObject({ postIngestCommand: "/hook {event_id}" });

    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({ status: "FAILED" }));
    const failed = await completeIngest(request({ status: "FAILED", errorCode: "x" }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(await failed.json()).toMatchObject({ postIngestCommand: null });

    prisma.recordingIntake.findUnique.mockResolvedValue(row({ status: "SUCCEEDED", audioHash: HASH }));
    const replay = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(await replay.json()).toMatchObject({
      alreadyFinal: true,
      postIngestCommand: "/hook {event_id}",
    });

    prisma.recordingIntake.findUnique.mockResolvedValue(row({ status: "REMOVED", audioHash: HASH }));
    const removed = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(await removed.json()).toMatchObject({ alreadyFinal: true, postIngestCommand: null });
  });

  it("records a rejection without syncing", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: "REJECTED", audioHash: HASH, errorCode: "duplicate" })
    );

    const response = await completeIngest(
      request({ status: "REJECTED", audioHash: HASH, errorCode: "duplicate", errorMessage: "dup" }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) }
    );

    expect(response.status).toBe(200);
    expect(syncCatalogGroup).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "REJECTED", errorCode: "duplicate" }),
      })
    );
  });

  it("is idempotent for terminal intakes", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row({ status: "SUCCEEDED", audioHash: HASH }));

    const response = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, alreadyFinal: true });
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
    expect(syncCatalogGroup).not.toHaveBeenCalled();
  });

  it("keeps SUCCEEDED but flags sync failures", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: "SUCCEEDED", audioHash: HASH, errorCode: "sync_failed" })
    );
    syncCatalogGroup.mockResolvedValue({
      groupId: CATALOG_ID,
      status: "error",
      changedSources: [],
      rowCounts: {},
      error: "row count dropped",
    });

    const response = await completeIngest(request({ status: "SUCCEEDED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: false,
      intake: { status: "SUCCEEDED", errorCode: "sync_failed" },
    });
    expect(assignIntakeEvent).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "SUCCEEDED",
          errorCode: "sync_failed",
          errorMessage: "Catalog sync failed: row count dropped",
        }),
      })
    );
  });

  it("returns 404 for unknown intakes and 400 for invalid bodies", async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(null);
    const missing = await completeIngest(request({ status: "FAILED" }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(missing.status).toBe(404);

    const invalid = await completeIngest(request({ status: "WHATEVER" }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(invalid.status).toBe(400);
  });

  it("rejects completion for a foreign intake before cleanup, sync or status changes", async () => {
    process.env.BESEDY_ARCHIVE_ID = "20251225_120000";
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: "20251225_120000", label: "Archive", isActive: true });
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    const response = await completeIngest(request({ status: "REMOVED", audioHash: HASH }), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(response.status).toBe(404);
    expect(syncCatalogGroup).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
  });

});
