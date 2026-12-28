import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { buildCatalogCapability } from "@/lib/access/capabilities";
import { GET } from "@/app/api/catalogs/[id]/uploads/route";
import { INGEST_ERROR_CODES, uploadResultListSchema } from "@/lib/ingest/types";
import { CATALOG_ROLES, grantForRole } from "@/lib/policy/catalog-permissions";
import cs from "../../messages/cs.json";
import en from "../../messages/en.json";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  capability: vi.fn(),
  intakes: vi.fn(),
  recordings: vi.fn(),
  updateMany: vi.fn(),
  findUnique: vi.fn(),
  jobs: vi.fn(),
}));

vi.mock("@/lib/auth/permissions", () => ({
  requireAuth: mocks.requireAuth,
  AuthError: class AuthError extends Error {
    constructor(message: string, public statusCode = 403) {
      super(message);
    }
  },
}));
vi.mock("@/lib/access/capabilities", async (original) => ({
  ...(await original<typeof import("@/lib/access/capabilities")>()),
  getCatalogCapability: mocks.capability,
}));
vi.mock("@/lib/archive", async (original) => ({
  ...(await original<typeof import("@/lib/archive")>()),
  assertArchiveCatalogId: vi.fn(),
}));
vi.mock("@/lib/catalog-sync", () => ({ syncCatalogGroup: vi.fn() }));
vi.mock("@/lib/jobs-api/server", () => ({
  fetchJobsApi: mocks.jobs,
  JobsApiConfigurationError: class extends Error {},
  JobsApiError: class extends Error {},
}));
vi.mock("@/lib/db", () => ({
  default: {
    recordingIntake: {
      findMany: mocks.intakes,
      updateMany: mocks.updateMany,
      findUnique: mocks.findUnique,
    },
    catalogEntry: { findMany: mocks.recordings },
  },
}));

const CATALOG = "20260201_120000";
const KNOWN = "a".repeat(64);
const GONE = "b".repeat(64);
const at = new Date("2026-12-01T10:00:00Z");

/** A stored upload with everything in it that a reader must not get. */
function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "cmf9abcdefghijklmnopqrstu",
    workflowGroupId: CATALOG,
    requestedById: "user-7",
    originalFilename: "talk.mp3",
    storedFilename: "source.mp3",
    mimeType: "audio/mpeg",
    expectedSizeBytes: BigInt(1000),
    receivedBytes: BigInt(1000),
    receivedChunks: 1,
    status: "SUCCEEDED",
    jobId: "6f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b",
    audioHash: KNOWN,
    errorCode: null,
    errorMessage: null,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    finishedAt: at,
    progressStep: 2,
    progressTotal: 5,
    progressLabel: "secret step",
    progressStepStartedAt: at,
    locationId: 3,
    dateYear: 2026,
    dateMonth: 11,
    dateDay: 30,
    eventId: 12,
    recorderId: 4,
    uploadBatchId: "batch",
    targetEventId: null,
    createDistinctEvent: false,
    workflowGroup: { label: "Main" },
    requestedBy: { id: "user-7", name: "Jana Nová", email: "jana@example.com" },
    location: { name: "Praha" },
    recorder: { name: "Petr" },
    ...overrides,
  };
}

const succeeded = {
  id: "cmf9abcdefghijklmnopqrstu",
  originalFilename: "talk.mp3",
  sizeBytes: 1000,
  status: "SUCCEEDED",
  statusUnconfirmed: false,
  errorCode: null,
  audioHash: KNOWN,
  eventId: 12,
  uploaderName: "Jana Nová",
  recorderName: "Petr",
  locationName: "Praha",
  dateYear: 2026,
  dateMonth: 11,
  dateDay: 30,
  createdAt: "2026-12-01T10:00:00.000Z",
};

/** Signs in somebody with a real grant, so the answer comes from the real policy. */
function signIn(role: (typeof CATALOG_ROLES)[number], canEnterPortal = true) {
  const capability = buildCatalogCapability(
    { userId: "u1", isAuthenticated: true, userStatus: "ACTIVE", canEnterPortal },
    CATALOG,
    true,
    grantForRole(role),
    role === "catalog_admin"
  );
  mocks.capability.mockResolvedValue(capability);
  return capability;
}

const get = (id = CATALOG) =>
  GET(new NextRequest(`http://localhost/api/catalogs/${id}/uploads`), {
    params: Promise.resolve({ id }),
  });

describe("GET /api/catalogs/:id/uploads", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAuth.mockResolvedValue("u1");
    mocks.intakes.mockResolvedValue([row()]);
    mocks.recordings.mockResolvedValue([{ audioHash: KNOWN }]);
  });

  it.each(["curator", "catalog_admin"] as const)("gives a %s the results and nothing else", async (role) => {
    signIn(role);
    mocks.intakes.mockResolvedValue([
      row(),
      row({
        id: "failed",
        status: "FAILED",
        audioHash: null,
        eventId: null,
        errorCode: "run_pipeline_failed",
        errorMessage: "run_pipeline exited with code 1.\n/srv/data/audio/talk.mp3: no such file",
        requestedBy: { id: "user-8", name: null, email: "nameless@example.com" },
        recorder: null,
      }),
      row({ id: "odd", status: "FAILED", errorCode: "removal_owner_mismatch", requestedBy: null }),
      // Its recording was removed from the catalog by another upload's row.
      row({ id: "gone", status: "REJECTED", audioHash: GONE, eventId: null, errorCode: "duplicate" }),
    ]);

    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      intakes: [
        succeeded,
        {
          ...succeeded,
          id: "failed",
          status: "FAILED",
          audioHash: null,
          eventId: null,
          errorCode: "run_pipeline_failed",
          uploaderName: null,
          recorderName: null,
        },
        { ...succeeded, id: "odd", status: "FAILED", errorCode: "unknown", uploaderName: null },
        { ...succeeded, id: "gone", status: "REJECTED", audioHash: null, eventId: null, errorCode: "duplicate" },
      ],
    });
    // The page accepts exactly what the server sends.
    expect(uploadResultListSchema.parse(body)).toEqual(body);
    expect(mocks.intakes).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workflowGroupId: CATALOG }, take: 50 })
    );
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it.each(["listener", "reader", "corrector", "host"] as const)("refuses a %s", async (role) => {
    signIn(role);
    const response = await get();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Access denied to the uploads", code: "FORBIDDEN" });
    expect(mocks.intakes).not.toHaveBeenCalled();
  });

  it("refuses a curator who may not enter the site, and another catalog", async () => {
    signIn("curator", false);
    expect((await get()).status).toBe(404);
    mocks.capability.mockResolvedValue({ ...signIn("curator"), catalogExists: false });
    expect((await get("20250101_000000")).status).toBe(404);
    expect(mocks.intakes).not.toHaveBeenCalled();
  });

  it("answers with an error when the uploads cannot be read, without saying why", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    signIn("curator");
    mocks.intakes.mockRejectedValue(new Error("connect /var/run/db.sock"));
    const response = await get();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to fetch upload", code: "INTERNAL_ERROR" });
  });

  it("ends an upload whose run stopped without a report", async () => {
    signIn("curator");
    const running = row({ status: "RUNNING", audioHash: null, eventId: null });
    mocks.intakes.mockResolvedValue([running]);
    mocks.jobs.mockResolvedValue({ status: "FAILED", error_message: "/srv/worker crashed", result: null });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.findUnique.mockResolvedValue({
      ...running,
      status: "FAILED",
      errorCode: "worker_failed",
      errorMessage: "/srv/worker crashed",
    });
    expect(await (await get()).json()).toEqual({
      intakes: [
        { ...succeeded, status: "FAILED", audioHash: null, eventId: null, errorCode: "worker_failed" },
      ],
    });
  });

  it("says when the state could not be checked", async () => {
    signIn("curator");
    mocks.intakes.mockResolvedValue([row({ status: "RUNNING", audioHash: null, eventId: null })]);
    mocks.jobs.mockRejectedValue(new Error("jobs service down"));
    expect(await (await get()).json()).toEqual({
      intakes: [
        { ...succeeded, status: "RUNNING", audioHash: null, eventId: null, statusUnconfirmed: true },
      ],
    });
  });

  it("is open only to roles that may open every recording and event it links to", () => {
    for (const role of CATALOG_ROLES) {
      const capability = signIn(role);
      if (capability.canPublishTranscript) expect(capability.canSeeUnreleased).toBe(true);
    }
  });
});

it("has words for every known error, in both languages", () => {
  for (const { admin } of [cs, en]) {
    expect(Object.keys(admin.ingest.errors).sort()).toEqual([...INGEST_ERROR_CODES].sort());
  }
});
