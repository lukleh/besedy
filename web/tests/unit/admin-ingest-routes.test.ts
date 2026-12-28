import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { GET as listIntakes } from '@/app/api/admin/ingest/route';
import { POST as createUpload } from '@/app/api/admin/ingest/uploads/route';
import { DELETE as abortUpload } from '@/app/api/admin/ingest/uploads/[intakeId]/route';
import { PUT as putChunk } from '@/app/api/admin/ingest/uploads/[intakeId]/chunks/[index]/route';
import { POST as finalizeUpload } from '@/app/api/admin/ingest/uploads/[intakeId]/finalize/route';

const mocks = vi.hoisted(() => ({
  uploadsDir: '',
}));

vi.mock('@/lib/auth/permissions', () => ({
  requireAuth: vi.fn(),
  AuthError: class AuthError extends Error {
    statusCode: number;

    constructor(message: string, statusCode = 403) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));

vi.mock('@/lib/access/capabilities', () => ({
  getAdminCapability: vi.fn(),
}));

vi.mock('@/lib/config', () => ({
  getUploadsDir: () => mocks.uploadsDir,
  getTextDataDir: () => {
    throw new Error('not configured');
  },
  getArtworkDir: () => {
    throw new Error('not configured');
  },
  getSourcesDir: () => {
    throw new Error('not configured');
  },
}));

vi.mock('@/lib/jobs-api/server', () => ({
  fetchJobsApi: vi.fn(),
  JobsApiConfigurationError: class JobsApiConfigurationError extends Error {},
  JobsApiError: class JobsApiError extends Error {
    status: number;
    payload: unknown;

    constructor(message: string, status: number, payload: unknown) {
      super(message);
      this.status = status;
      this.payload = payload;
    }
  },
}));

vi.mock('@/lib/audit/logger', () => ({
  logContentEvent: vi.fn(),
}));

vi.mock('@/lib/catalog-sync', () => ({
  syncCatalogGroup: vi.fn(),
}));

vi.mock('@/lib/ingest/event', () => ({
  assignIntakeEvent: vi.fn(),
}));

vi.mock('@/lib/ingest/open-failures', () => ({
  findOpenFailureIds: vi.fn(async () => []),
}));

vi.mock('@/lib/db', () => ({
  default: {
    workflowGroup: { findFirst: vi.fn(), findUnique: vi.fn() },
    location: { findFirst: vi.fn() },
    recorder: { findFirst: vi.fn() },
    catalogEvent: { findFirst: vi.fn() },
    recordingIntake: {
      create: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

const CATALOG_ID = '20260201_120000';
const INTAKE_ID = 'cmf9abcdefghijklmnopqrstu';
const JOB_ID = '6f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b';

interface MutationRequestInit {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}

function mutationRequest(url: string, init: MutationRequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('origin', 'http://localhost');
  return new NextRequest(`http://localhost${url}`, {
    method: init.method,
    body: init.body,
    headers,
  });
}

function jsonRequest(url: string, body: unknown, method = 'POST') {
  return mutationRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function baseRow(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-09-08T10:00:00Z');
  return {
    id: INTAKE_ID,
    workflowGroupId: CATALOG_ID,
    requestedById: 'admin-1',
    originalFilename: 'talk.mp3',
    storedFilename: 'source.mp3',
    mimeType: 'audio/mpeg',
    expectedSizeBytes: BigInt(10),
    receivedBytes: BigInt(0),
    receivedChunks: 0,
    status: 'UPLOADING',
    jobId: null,
    audioHash: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    workflowGroup: { label: 'Main' },
    requestedBy: { id: 'admin-1', name: 'Admin', email: 'admin@besedy.test' },
    ...overrides,
  };
}

async function writeChunk(
  dir: string,
  index: number,
  contents: string,
): Promise<void> {
  const chunksDir = path.join(dir, '.chunks');
  await fs.mkdir(chunksDir, { recursive: true });
  await fs.writeFile(path.join(chunksDir, `${index}.part`), contents);
}

describe('admin ingest routes', () => {
  let requireAuth: ReturnType<typeof vi.fn>;
  let getAdminCapability: ReturnType<typeof vi.fn>;
  let fetchJobsApi: ReturnType<typeof vi.fn>;
  let logContentEvent: ReturnType<typeof vi.fn>;
  let syncCatalogGroup: ReturnType<typeof vi.fn>;
  let assignIntakeEvent: ReturnType<typeof vi.fn>;
  let prisma: {
    workflowGroup: { findFirst: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
    location: { findFirst: ReturnType<typeof vi.fn> };
    recorder: { findFirst: ReturnType<typeof vi.fn> };
    catalogEvent: { findFirst: ReturnType<typeof vi.fn> };
    recordingIntake: {
      create: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      findUniqueOrThrow: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      deleteMany: ReturnType<typeof vi.fn>;
    };
    $transaction: ReturnType<typeof vi.fn>;
  };

  /** The newest uploads; no older one is unfinished. */
  const listNewest = (rows: unknown[]) =>
    prisma.recordingIntake.findMany.mockImplementation(async ({ where }: { where: object }) =>
      'OR' in where ? [] : rows,
    );

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv('BESEDY_ARCHIVE_ID', CATALOG_ID);
    mocks.uploadsDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'besedy-ingest-'),
    );
    process.env.BESEDY_ALLOWED_PATHS = mocks.uploadsDir;

    requireAuth = (await import('@/lib/auth/permissions'))
      .requireAuth as ReturnType<typeof vi.fn>;
    getAdminCapability = (await import('@/lib/access/capabilities'))
      .getAdminCapability as ReturnType<typeof vi.fn>;
    fetchJobsApi = (await import('@/lib/jobs-api/server'))
      .fetchJobsApi as ReturnType<typeof vi.fn>;
    logContentEvent = (await import('@/lib/audit/logger'))
      .logContentEvent as ReturnType<typeof vi.fn>;
    syncCatalogGroup = (await import('@/lib/catalog-sync'))
      .syncCatalogGroup as ReturnType<typeof vi.fn>;
    assignIntakeEvent = (await import('@/lib/ingest/event'))
      .assignIntakeEvent as ReturnType<typeof vi.fn>;
    assignIntakeEvent.mockResolvedValue({ eventId: null, errorCode: null, errorMessage: null });
    prisma = (await import('@/lib/db')).default as unknown as typeof prisma;
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: CATALOG_ID, isActive: true });
    prisma.$transaction.mockImplementation((run: (tx: typeof prisma) => unknown) => run(prisma));

    requireAuth.mockResolvedValue('admin-1');
    getAdminCapability.mockResolvedValue({ canAccessAdmin: true });
    syncCatalogGroup.mockResolvedValue({
      groupId: CATALOG_ID,
      status: 'success',
      changedSources: [],
      rowCounts: {},
    });
  });

  afterEach(async () => {
    await fs.rm(mocks.uploadsDir, { recursive: true, force: true });
    delete process.env.BESEDY_ALLOWED_PATHS;
  });

  it('rejects non-admins on every route', async () => {
    getAdminCapability.mockResolvedValue({ canAccessAdmin: false });

    const responses = await Promise.all([
      listIntakes(new NextRequest('http://localhost/api/admin/ingest')),
      createUpload(
        jsonRequest('/api/admin/ingest/uploads', {
          catalogId: CATALOG_ID,
          filename: 'talk.mp3',
          sizeBytes: 10,
        }),
      ),
      putChunk(
        mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/chunks/0`, {
          method: 'PUT',
          body: 'abc',
        }),
        { params: Promise.resolve({ intakeId: INTAKE_ID, index: '0' }) },
      ),
      finalizeUpload(
        jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
        {
          params: Promise.resolve({ intakeId: INTAKE_ID }),
        },
      ),
      abortUpload(
        mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}`, {
          method: 'DELETE',
        }),
        {
          params: Promise.resolve({ intakeId: INTAKE_ID }),
        },
      ),
    ]);

    expect(responses.map((response) => response.status)).toEqual([
      403, 403, 403, 403, 403,
    ]);
    expect(prisma.recordingIntake.create).not.toHaveBeenCalled();
  });

  it('creates an upload with an immutable-chunk staging directory', async () => {
    prisma.workflowGroup.findFirst.mockResolvedValue({ id: CATALOG_ID });
    prisma.recordingIntake.create.mockResolvedValue(baseRow());

    const response = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', {
        catalogId: CATALOG_ID,
        filename: 'talk.mp3',
        sizeBytes: 10,
        mimeType: 'audio/mpeg',
      }),
    );

    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload).toMatchObject({
      intakeId: INTAKE_ID,
      chunkSizeBytes: 50_000_000,
    });
    expect(prisma.recordingIntake.create).toHaveBeenCalledWith({
      data: {
        workflowGroupId: CATALOG_ID,
        requestedById: 'admin-1',
        originalFilename: 'talk.mp3',
        storedFilename: 'source.mp3',
        mimeType: 'audio/mpeg',
        expectedSizeBytes: BigInt(10),
        locationId: null,
        dateYear: null,
        dateMonth: null,
        dateDay: null,
        recorderId: null,
        uploadBatchId: null,
        targetEventId: null,
        createDistinctEvent: false,
      },
    });
    const incomingDir = path.join(
      mocks.uploadsDir,
      CATALOG_ID,
      'incoming',
      INTAKE_ID,
    );
    await expect(
      fs.stat(path.join(incomingDir, 'source.mp3')),
    ).rejects.toThrow();
    expect(
      (await fs.stat(path.join(incomingDir, '.chunks'))).isDirectory(),
    ).toBe(true);
    // Every created level must be writable by the host worker (a different UID).
    for (const dir of [
      path.join(mocks.uploadsDir, CATALOG_ID),
      path.join(mocks.uploadsDir, CATALOG_ID, 'incoming'),
      path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID),
      path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID, '.chunks'),
    ]) {
      expect((await fs.stat(dir)).mode & 0o2777).toBe(0o2770);
    }
  });

  it('stores the place and date the event is created from', async () => {
    prisma.workflowGroup.findFirst.mockResolvedValue({ id: CATALOG_ID });
    prisma.location.findFirst.mockResolvedValue({ id: 7 });
    prisma.recordingIntake.create.mockResolvedValue(baseRow());

    const response = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', {
        catalogId: CATALOG_ID,
        filename: 'talk.mp3',
        sizeBytes: 10,
        locationId: 7,
        dateYear: 2026,
        dateMonth: 11,
        dateDay: 17,
      }),
    );

    expect(response.status).toBe(201);
    expect(prisma.location.findFirst).toHaveBeenCalledWith({
      where: { id: 7, workflowGroupId: CATALOG_ID },
      select: { id: true },
    });
    expect(prisma.recordingIntake.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        locationId: 7,
        dateYear: 2026,
        dateMonth: 11,
        dateDay: 17,
      }),
    });
  });

  it('stores the recorder on its own, and rejects a foreign one', async () => {
    prisma.workflowGroup.findFirst.mockResolvedValue({ id: CATALOG_ID });
    prisma.recorder.findFirst.mockResolvedValue({ id: 3 });
    prisma.recordingIntake.create.mockResolvedValue(baseRow());
    const base = { catalogId: CATALOG_ID, filename: 'talk.mp3', sizeBytes: 10 };

    const response = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', { ...base, recorderId: 3 }),
    );

    expect(response.status).toBe(201);
    expect(prisma.recorder.findFirst).toHaveBeenCalledWith({
      where: { id: 3, workflowGroupId: CATALOG_ID },
      select: { id: true },
    });
    expect(prisma.recordingIntake.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ recorderId: 3, locationId: null, dateYear: null }),
    });

    prisma.recordingIntake.create.mockClear();
    prisma.recorder.findFirst.mockResolvedValue(null);
    const foreign = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', { ...base, recorderId: 99 }),
    );
    expect(foreign.status).toBe(400);
    expect(prisma.recordingIntake.create).not.toHaveBeenCalled();
  });

  it('stores the upload batch and the chosen event, and checks the event', async () => {
    prisma.workflowGroup.findFirst.mockResolvedValue({ id: CATALOG_ID });
    prisma.location.findFirst.mockResolvedValue({ id: 7 });
    prisma.catalogEvent.findFirst.mockResolvedValue({ id: 9 });
    prisma.recordingIntake.create.mockResolvedValue(baseRow());
    const batch = '0b9c6c1e-5a61-4b7e-9d32-3c6f5f1a2b3c';
    const base = {
      catalogId: CATALOG_ID,
      filename: 'talk.mp3',
      sizeBytes: 10,
      locationId: 7,
      dateYear: 2026,
      uploadBatchId: batch,
    };

    const chosen = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', { ...base, targetEventId: 9 }),
    );
    expect(chosen.status).toBe(201);
    expect(prisma.recordingIntake.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        uploadBatchId: batch,
        targetEventId: 9,
        createDistinctEvent: false,
      }),
    });

    prisma.recordingIntake.create.mockClear();
    for (const body of [
      { ...base, targetEventId: 9, createDistinctEvent: true },
      { catalogId: CATALOG_ID, filename: 'talk.mp3', sizeBytes: 10, targetEventId: 9 },
      { ...base, uploadBatchId: 'not-a-uuid' },
    ]) {
      const response = await createUpload(jsonRequest('/api/admin/ingest/uploads', body));
      expect(response.status).toBe(400);
    }
    prisma.catalogEvent.findFirst.mockResolvedValue(null);
    const foreign = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', { ...base, targetEventId: 99 }),
    );
    expect(foreign.status).toBe(400);
    expect(prisma.recordingIntake.create).not.toHaveBeenCalled();
  });

  it('rejects an incomplete or invalid place and date, and a foreign location', async () => {
    prisma.workflowGroup.findFirst.mockResolvedValue({ id: CATALOG_ID });
    const base = { catalogId: CATALOG_ID, filename: 'talk.mp3', sizeBytes: 10 };
    for (const body of [
      { ...base, locationId: 7 },
      { ...base, dateYear: 2026 },
      { ...base, locationId: 7, dateYear: 2026, dateDay: 3 },
      { ...base, locationId: 7, dateYear: 2026, dateMonth: 2, dateDay: 30 },
    ]) {
      const response = await createUpload(jsonRequest('/api/admin/ingest/uploads', body));
      expect(response.status).toBe(400);
    }

    prisma.location.findFirst.mockResolvedValue(null);
    const foreign = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', { ...base, locationId: 99, dateYear: 2026 }),
    );
    expect(foreign.status).toBe(400);
    expect(prisma.recordingIntake.create).not.toHaveBeenCalled();
  });

  it('rejects unsupported extensions, oversized files and inactive catalogs', async () => {
    const badExt = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', {
        catalogId: CATALOG_ID,
        filename: 'notes.txt',
        sizeBytes: 10,
      }),
    );
    expect(badExt.status).toBe(400);

    process.env.INGEST_MAX_UPLOAD_BYTES = '5';
    const tooLarge = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', {
        catalogId: CATALOG_ID,
        filename: 'talk.mp3',
        sizeBytes: 10,
      }),
    );
    expect(tooLarge.status).toBe(413);
    delete process.env.INGEST_MAX_UPLOAD_BYTES;

    prisma.workflowGroup.findFirst.mockResolvedValue(null);
    const inactive = await createUpload(
      jsonRequest('/api/admin/ingest/uploads', {
        catalogId: CATALOG_ID,
        filename: 'talk.mp3',
        sizeBytes: 10,
      }),
    );
    expect(inactive.status).toBe(400);
    expect(prisma.recordingIntake.create).not.toHaveBeenCalled();
  });

  it('publishes sequential immutable chunks and rejects out-of-order or oversized ones', async () => {
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await fs.mkdir(path.join(dir, '.chunks'), { recursive: true });

    prisma.recordingIntake.findUnique.mockResolvedValue(baseRow());
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });

    const first = await putChunk(
      mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/chunks/0`, {
        method: 'PUT',
        body: 'hello',
      }),
      { params: Promise.resolve({ intakeId: INTAKE_ID, index: '0' }) },
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      intakeId: INTAKE_ID,
      receivedBytes: 5,
      receivedChunks: 1,
    });
    expect(await fs.readFile(path.join(dir, '.chunks', '0.part'), 'utf8')).toBe(
      'hello',
    );
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith({
      where: {
        id: INTAKE_ID,
        status: 'UPLOADING',
        receivedChunks: 0,
        receivedBytes: BigInt(0),
      },
      data: {
        receivedChunks: { increment: 1 },
        receivedBytes: { increment: BigInt(5) },
      },
    });

    prisma.recordingIntake.findUnique.mockResolvedValue(
      baseRow({ receivedBytes: BigInt(5), receivedChunks: 1 }),
    );
    const wrongIndex = await putChunk(
      mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/chunks/0`, {
        method: 'PUT',
        body: 'again',
      }),
      { params: Promise.resolve({ intakeId: INTAKE_ID, index: '0' }) },
    );
    expect(wrongIndex.status).toBe(409);
    expect(await wrongIndex.json()).toMatchObject({ expectedIndex: 1 });

    const tooBig = await putChunk(
      mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/chunks/1`, {
        method: 'PUT',
        body: 'this exceeds the remaining five bytes',
      }),
      { params: Promise.resolve({ intakeId: INTAKE_ID, index: '1' }) },
    );
    expect(tooBig.status).toBe(413);
    await expect(
      fs.stat(path.join(dir, '.chunks', '1.part')),
    ).rejects.toThrow();
  });

  it('leaves a published chunk recoverable when the database commit loses a race', async () => {
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await fs.mkdir(path.join(dir, '.chunks'), { recursive: true });
    prisma.recordingIntake.findUnique
      .mockResolvedValueOnce(
        baseRow({ receivedBytes: BigInt(5), receivedChunks: 1 }),
      )
      .mockResolvedValueOnce(
        baseRow({ receivedBytes: BigInt(10), receivedChunks: 2 }),
      );
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 0 });

    const response = await putChunk(
      mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/chunks/1`, {
        method: 'PUT',
        body: 'world',
      }),
      { params: Promise.resolve({ intakeId: INTAKE_ID, index: '1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ expectedIndex: 2 });
    expect(await fs.readFile(path.join(dir, '.chunks', '1.part'), 'utf8')).toBe(
      'world',
    );
    expect(prisma.recordingIntake.update).not.toHaveBeenCalled();
  });

  it('finalizes a complete upload by submitting the ingest job', async () => {
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await writeChunk(dir, 0, '01234');
    await writeChunk(dir, 1, '56789');

    const complete = baseRow({ receivedBytes: BigInt(10), receivedChunks: 2 });
    prisma.recordingIntake.findUnique.mockResolvedValue(complete);
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue({
      ...complete,
      status: 'QUEUED',
      jobId: JOB_ID,
    });
    fetchJobsApi.mockResolvedValue({
      id: JOB_ID,
      kind: 'INGEST',
      status: 'QUEUED',
      requested_by_id: 'admin-1',
      catalog_id: CATALOG_ID,
      payload: { intakeId: INTAKE_ID, originalFilename: 'talk.mp3' },
    });

    const response = await finalizeUpload(
      jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      intake: { id: INTAKE_ID, status: 'QUEUED', jobId: JOB_ID, sizeBytes: 10 },
    });
    expect(fetchJobsApi).toHaveBeenCalledWith(
      `/catalogs/${CATALOG_ID}/ingest/jobs`,
      {
        method: 'POST',
        body: {
          intakeId: INTAKE_ID,
          originalFilename: 'talk.mp3',
          requestedById: 'admin-1',
        },
        schema: expect.anything(),
      },
    );
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith({
      where: { id: INTAKE_ID, status: 'UPLOADING' },
      data: { status: 'QUEUED', jobId: JOB_ID, errorCode: null },
    });
    expect(logContentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'RECORDING_INGEST_REQUESTED',
        resourceId: INTAKE_ID,
      }),
    );
    expect(await fs.readFile(path.join(dir, 'source.mp3'), 'utf8')).toBe(
      '0123456789',
    );
  });

  it('refuses to finalize an incomplete upload', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(
      baseRow({ receivedBytes: BigInt(4) }),
    );

    const response = await finalizeUpload(
      jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(400);
    expect(fetchJobsApi).not.toHaveBeenCalled();
  });

  it('marks the intake FAILED and removes the file when the jobs API rejects the submit', async () => {
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'source.mp3'), '0123456789');
    const complete = baseRow({ receivedBytes: BigInt(10), receivedChunks: 1 });
    prisma.recordingIntake.findUnique.mockResolvedValue(complete);
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
    prisma.recordingIntake.update.mockResolvedValue({
      ...complete,
      status: 'FAILED',
      errorCode: 'submit_failed',
    });
    const { JobsApiError } = await import('@/lib/jobs-api/server');
    fetchJobsApi.mockRejectedValue(new JobsApiError('bad request', 400, null));

    const response = await finalizeUpload(
      jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(502);
    expect(prisma.recordingIntake.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          errorCode: 'submit_failed',
        }),
      }),
    );
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it('keeps the upload for retry when the jobs API is unreachable or misconfigured', async () => {
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'source.mp3'), '0123456789');
    const complete = baseRow({ receivedBytes: BigInt(10), receivedChunks: 1 });
    prisma.recordingIntake.findUnique.mockResolvedValue(complete);
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
    const { JobsApiError, JobsApiConfigurationError } =
      await import('@/lib/jobs-api/server');

    for (const error of [
      new JobsApiError('jobs api down', 503, null),
      new JobsApiConfigurationError('JOBS_API_BASE_URL is not configured'),
    ]) {
      fetchJobsApi.mockRejectedValueOnce(error);
      const response = await finalizeUpload(
        jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
        { params: Promise.resolve({ intakeId: INTAKE_ID }) },
      );
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ retryable: true });
    }

    expect(prisma.recordingIntake.update).not.toHaveBeenCalled();
    expect((await fs.stat(path.join(dir, 'source.mp3'))).size).toBe(10);
  });

  it('refuses to discard an upload whose submit may have started a run', async () => {
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'source.mp3'), '0123456789');
    const row = baseRow({ receivedBytes: BigInt(10), receivedChunks: 1 });
    type Args = { where: Record<string, unknown>; data?: Record<string, unknown> };
    const matches = ({ where }: Args) =>
      Object.entries(where).every(([key, value]) => row[key as keyof typeof row] === value);
    prisma.recordingIntake.findUnique.mockImplementation(async () => ({ ...row }));
    prisma.recordingIntake.updateMany.mockImplementation(async (args: Args) => {
      if (!matches(args)) return { count: 0 };
      Object.assign(row, args.data);
      return { count: 1 };
    });
    prisma.recordingIntake.deleteMany.mockImplementation(async (args: Args) => ({
      count: matches(args) ? 1 : 0,
    }));
    // The jobs API creates the run, but its response is lost.
    fetchJobsApi.mockImplementation(async () => {
      expect(row.errorCode).toBe('submit_unconfirmed');
      throw new TypeError('fetch failed');
    });

    const finalized = await finalizeUpload(
      jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );
    expect(finalized.status).toBe(502);
    const discarded = await abortUpload(
      mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}`, { method: 'DELETE' }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(discarded.status).toBe(409);
    expect((await fs.stat(path.join(dir, 'source.mp3'))).size).toBe(10);

    // That run has moved the file by the time the admin submits again.
    await fs.rm(path.join(dir, 'source.mp3'));
    prisma.recordingIntake.findUniqueOrThrow.mockImplementation(async () => ({ ...row }));
    const retry = () => finalizeUpload(
      jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    // A rejected retry says nothing about the first submit.
    const { JobsApiError } = await import('@/lib/jobs-api/server');
    fetchJobsApi.mockRejectedValueOnce(new JobsApiError('unauthorized', 401, null));
    const rejected = await retry();
    expect(rejected.status).toBe(502);
    expect(await rejected.json()).toMatchObject({ retryable: true });
    expect(prisma.recordingIntake.update).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'UPLOADING', errorCode: 'submit_unconfirmed' });
    await expect(fs.stat(dir)).resolves.toBeDefined();

    fetchJobsApi.mockResolvedValue({ id: JOB_ID });
    const retried = await retry();

    expect(retried.status).toBe(200);
    expect(row).toMatchObject({ status: 'QUEUED', jobId: JOB_ID, errorCode: null });
  });

  it('submits nothing when the upload was discarded meanwhile', async () => {
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'source.mp3'), '0123456789');
    prisma.recordingIntake.findUnique.mockResolvedValue(
      baseRow({ receivedBytes: BigInt(10), receivedChunks: 1 }),
    );
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 0 });

    const response = await finalizeUpload(
      jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(409);
    expect(fetchJobsApi).not.toHaveBeenCalled();
  });

  it('lists intakes and reconciles terminal Prefect states', async () => {
    const running = baseRow({
      status: 'RUNNING',
      jobId: JOB_ID,
      receivedBytes: BigInt(10),
    });
    listNewest([running]);
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
    prisma.recordingIntake.findUnique.mockResolvedValue({
      ...running,
      status: 'FAILED',
      errorCode: 'worker_failed',
      errorMessage: 'Crashed',
    });
    fetchJobsApi.mockResolvedValue({
      id: JOB_ID,
      kind: 'INGEST',
      status: 'FAILED',
      requested_by_id: 'admin-1',
      catalog_id: CATALOG_ID,
      payload: {},
      error_message: 'Crashed',
      prefectStateName: 'Crashed',
      finished_at: '2026-10-04T01:00:00.000Z',
    });

    const response = await listIntakes(
      new NextRequest(
        `http://localhost/api/admin/ingest?catalogId=${CATALOG_ID}&limit=5`,
      ),
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.intakes).toHaveLength(1);
    expect(payload.intakes[0]).toMatchObject({
      status: 'FAILED',
      errorCode: 'worker_failed',
      catalogLabel: 'Main',
      prefectStateName: 'Crashed',
    });
    expect(prisma.recordingIntake.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workflowGroupId: CATALOG_ID },
        take: 5,
      }),
    );
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: INTAKE_ID, status: 'RUNNING' },
        data: expect.objectContaining({
          status: 'FAILED',
          errorCode: 'worker_failed',
          // The run's own end, not the time of this poll.
          finishedAt: new Date('2026-10-04T01:00:00.000Z'),
        }),
      }),
    );
  });

  it('adds older uploads that are unfinished or still wait', async () => {
    const newest = baseRow({ status: 'SUCCEEDED' });
    const removing = baseRow({ id: 'cmf9olderremoving0000000', status: 'REMOVING' });
    prisma.recordingIntake.findMany.mockResolvedValueOnce([newest]).mockResolvedValueOnce([removing]);

    const response = await listIntakes(new NextRequest('http://localhost/api/admin/ingest?limit=1'));
    expect((await response.json()).intakes).toMatchObject([{ status: 'SUCCEEDED' }, { status: 'REMOVING' }]);
    expect(prisma.recordingIntake.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          workflowGroupId: CATALOG_ID,
          id: { notIn: [newest.id] },
          OR: [{ status: { in: ['UPLOADING', 'QUEUED', 'RUNNING', 'REMOVING'] } }, { id: { in: [] } }],
        },
      }),
    );
  });

  it('keeps an unreachable job active and flags its state as unchecked', async () => {
    const running = baseRow({
      status: 'RUNNING',
      jobId: JOB_ID,
      receivedBytes: BigInt(10),
    });
    const finished = baseRow({ id: 'cmf9finishedintake0000000', status: 'SUCCEEDED' });
    listNewest([running, finished]);
    const { JobsApiError } = await import('@/lib/jobs-api/server');
    fetchJobsApi.mockRejectedValue(new JobsApiError('jobs api down', 503, null));

    const response = await listIntakes(
      new NextRequest('http://localhost/api/admin/ingest?limit=5'),
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.intakes).toMatchObject([
      { status: 'RUNNING', jobStateUnavailable: true },
      { status: 'SUCCEEDED', jobStateUnavailable: false },
    ]);
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
  });

  it('recovers an outcome the worker could not deliver and syncs on success', async () => {
    const running = baseRow({
      status: 'RUNNING',
      jobId: JOB_ID,
      receivedBytes: BigInt(10),
    });
    listNewest([running]);
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
    prisma.recordingIntake.findUnique.mockResolvedValue({
      ...running,
      status: 'SUCCEEDED',
      audioHash: 'b'.repeat(64),
    });
    const outcome = {
      status: 'SUCCEEDED',
      audioHash: 'B'.repeat(64),
      errorCode: null,
      errorMessage: null,
    };
    fetchJobsApi.mockResolvedValue({
      id: JOB_ID,
      kind: 'INGEST',
      status: 'FAILED',
      requested_by_id: 'admin-1',
      catalog_id: CATALOG_ID,
      payload: {},
      error_message: 'Completion report failed: web down.',
      result: {
        protocol: 'besedy-job',
        version: 1,
        kind: 'result',
        catalogId: CATALOG_ID,
        intakeId: INTAKE_ID,
        attempt: 1,
        payload: outcome,
      },
      prefectStateName: 'Failed',
    });
    assignIntakeEvent.mockResolvedValue({ eventId: 42, errorCode: null, errorMessage: null });

    const response = await listIntakes(
      new NextRequest('http://localhost/api/admin/ingest'),
    );

    expect(response.status).toBe(200);
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: INTAKE_ID, status: 'RUNNING' },
        data: expect.objectContaining({
          status: 'SUCCEEDED',
          audioHash: 'b'.repeat(64),
          eventId: 42,
        }),
      }),
    );
    expect(syncCatalogGroup).toHaveBeenCalledWith(CATALOG_ID);
    expect(assignIntakeEvent).toHaveBeenCalledWith(running, 'b'.repeat(64));
  });

  it.each([
    { catalogId: 'other-archive', intakeId: INTAKE_ID },
    { catalogId: CATALOG_ID, intakeId: 'other-intake' },
  ])(
    'rejects a result from a different catalog or intake: %s',
    async (scope) => {
      const running = baseRow({ status: 'RUNNING', jobId: JOB_ID });
      listNewest([running]);
      prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
      prisma.recordingIntake.findUnique.mockResolvedValue({
        ...running,
        status: 'FAILED',
      });
      fetchJobsApi.mockResolvedValue({
        id: JOB_ID,
        kind: 'INGEST',
        status: 'FAILED',
        requested_by_id: 'admin-1',
        catalog_id: CATALOG_ID,
        payload: {},
        error_message: 'Completion report failed',
        result: {
          protocol: 'besedy-job',
          version: 1,
          kind: 'result',
          attempt: 1,
          ...scope,
          payload: {
            status: 'SUCCEEDED',
            audioHash: 'b'.repeat(64),
            errorCode: null,
            errorMessage: null,
          },
        },
      });

      await listIntakes(new NextRequest('http://localhost/api/admin/ingest'));

      expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'FAILED',
            errorCode: 'worker_failed',
          }),
        }),
      );
      expect(syncCatalogGroup).not.toHaveBeenCalled();
    },
  );

  it('flags a completed run whose callback never arrived and re-syncs', async () => {
    const queued = baseRow({
      status: 'QUEUED',
      jobId: JOB_ID,
      receivedBytes: BigInt(10),
    });
    listNewest([queued]);
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
    prisma.recordingIntake.findUnique.mockResolvedValue({
      ...queued,
      status: 'SUCCEEDED',
      errorCode: 'completion_missing',
    });
    fetchJobsApi.mockResolvedValue({
      id: JOB_ID,
      kind: 'INGEST',
      status: 'SUCCEEDED',
      requested_by_id: 'admin-1',
      catalog_id: CATALOG_ID,
      payload: {},
    });

    const response = await listIntakes(
      new NextRequest('http://localhost/api/admin/ingest'),
    );

    expect(response.status).toBe(200);
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: INTAKE_ID, status: 'QUEUED' },
        data: expect.objectContaining({
          status: 'SUCCEEDED',
          errorCode: 'completion_missing',
        }),
      }),
    );
    expect(syncCatalogGroup).toHaveBeenCalledWith(CATALOG_ID);
  });

  it('aborts only uploads that were not submitted', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(
      baseRow({ status: 'QUEUED' }),
    );
    prisma.recordingIntake.deleteMany.mockResolvedValue({ count: 0 });
    const dir = path.join(mocks.uploadsDir, CATALOG_ID, 'incoming', INTAKE_ID);
    await fs.mkdir(dir, { recursive: true });
    const queued = await abortUpload(
      mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );
    expect(queued.status).toBe(409);
    await expect(fs.stat(dir)).resolves.toBeDefined();

    prisma.recordingIntake.deleteMany.mockResolvedValue({ count: 1 });
    prisma.recordingIntake.findUnique.mockResolvedValue(baseRow());
    const uploading = await abortUpload(
      mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );
    expect(uploading.status).toBe(204);
    expect(prisma.recordingIntake.deleteMany).toHaveBeenLastCalledWith({
      where: { id: INTAKE_ID, status: 'UPLOADING', errorCode: null },
    });
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it('refuses uploads into a foreign source before creating a row or directory', async () => {
    vi.stubEnv('BESEDY_ARCHIVE_ID', '20251225_120000');
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: '20251225_120000', label: 'Archive', isActive: true });
    const response = await createUpload(jsonRequest('/api/admin/ingest/uploads', {
      catalogId: CATALOG_ID, filename: 'talk.mp3', sizeBytes: 10,
    }));
    expect(response.status).toBe(404);
    expect(prisma.recordingIntake.create).not.toHaveBeenCalled();
    expect(await fs.readdir(mocks.uploadsDir)).toEqual([]);
  });

  it('refuses chunking, finalizing and deleting an existing foreign intake', async () => {
    vi.stubEnv('BESEDY_ARCHIVE_ID', '20251225_120000');
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: '20251225_120000', label: 'Archive', isActive: true });
    prisma.recordingIntake.findUnique.mockResolvedValue(baseRow());
    const responses = [
      await putChunk(mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/chunks/0`, { method: 'PUT', body: 'abc' }), {
        params: Promise.resolve({ intakeId: INTAKE_ID, index: '0' }),
      }),
      await finalizeUpload(jsonRequest(`/api/admin/ingest/uploads/${INTAKE_ID}/finalize`, {}), {
        params: Promise.resolve({ intakeId: INTAKE_ID }),
      }),
      await abortUpload(mutationRequest(`/api/admin/ingest/uploads/${INTAKE_ID}`, { method: 'DELETE' }), {
        params: Promise.resolve({ intakeId: INTAKE_ID }),
      }),
    ];
    expect(responses.map((response) => response.status)).toEqual([404, 404, 404]);
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.deleteMany).not.toHaveBeenCalled();
    expect(fetchJobsApi).not.toHaveBeenCalled();
    expect(await fs.readdir(mocks.uploadsDir)).toEqual([]);
  });

});
