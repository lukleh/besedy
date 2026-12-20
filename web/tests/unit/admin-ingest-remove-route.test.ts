import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { POST as removeIntake } from '@/app/api/admin/ingest/[intakeId]/remove/route';
import { POST as completeIngest } from '@/app/api/internal/ingest/[intakeId]/complete/route';
import { GET as listIntakes } from '@/app/api/admin/ingest/route';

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

vi.mock('@/lib/ingest/removal', () => ({
  removeRecordingWebState: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  default: {
    workflowGroup: { findUnique: vi.fn() },
    recordingIntake: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

const CATALOG_ID = '20260201_120000';
const INTAKE_ID = 'cmf9abcdefghijklmnopqrstu';
const JOB_ID = '6f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const REMOVAL_JOB_ID = '7a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d';
const HASH = 'b'.repeat(64);
const originalEnv = process.env;

function adminRequest(url: string, body: unknown = {}) {
  return new NextRequest(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify(body),
  });
}

function workerRequest(intakeId: string, body: unknown) {
  return new NextRequest(
    `http://localhost/api/internal/ingest/${intakeId}/complete`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer job-secret',
      },
      body: JSON.stringify(body),
    },
  );
}

function row(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-09-08T10:00:00Z');
  return {
    id: INTAKE_ID,
    workflowGroupId: CATALOG_ID,
    requestedById: 'admin-1',
    originalFilename: 'talk.mp3',
    storedFilename: 'source.mp3',
    mimeType: null,
    expectedSizeBytes: BigInt(10),
    receivedBytes: BigInt(10),
    receivedChunks: 1,
    status: 'SUCCEEDED',
    jobId: JOB_ID,
    audioHash: HASH,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: now,
    workflowGroup: { label: 'Main' },
    requestedBy: { id: 'admin-1', name: 'Admin', email: null },
    ...overrides,
  };
}

async function createAcceptedDir(
  files: Record<string, string>,
): Promise<string> {
  const acceptedDir = path.join(
    mocks.uploadsDir,
    CATALOG_ID,
    'accepted',
    INTAKE_ID,
  );
  await fs.mkdir(acceptedDir, { recursive: true });
  await Promise.all(
    Object.entries(files).map(([name, content]) =>
      fs.writeFile(path.join(acceptedDir, name), content),
    ),
  );
  return acceptedDir;
}

describe('admin ingest removal', () => {
  let fetchJobsApi: ReturnType<typeof vi.fn>;
  let removeRecordingWebState: ReturnType<typeof vi.fn>;
  let syncCatalogGroup: ReturnType<typeof vi.fn>;
  let logContentEvent: ReturnType<typeof vi.fn>;
  let prisma: {
    workflowGroup: { findUnique: ReturnType<typeof vi.fn> };
    recordingIntake: {
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      findUniqueOrThrow: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, BESEDY_JOB_SERVICE_SECRET: 'job-secret' };
    vi.stubEnv('BESEDY_ARCHIVE_ID', CATALOG_ID);
    mocks.uploadsDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'besedy-remove-'),
    );

    const permissions = await import('@/lib/auth/permissions');
    (permissions.requireAuth as ReturnType<typeof vi.fn>).mockResolvedValue(
      'admin-1',
    );
    const access = await import('@/lib/access/capabilities');
    (access.getAdminCapability as ReturnType<typeof vi.fn>).mockResolvedValue({
      canAccessAdmin: true,
    });
    fetchJobsApi = (await import('@/lib/jobs-api/server'))
      .fetchJobsApi as ReturnType<typeof vi.fn>;
    removeRecordingWebState = (await import('@/lib/ingest/removal'))
      .removeRecordingWebState as ReturnType<typeof vi.fn>;
    syncCatalogGroup = (await import('@/lib/catalog-sync'))
      .syncCatalogGroup as ReturnType<typeof vi.fn>;
    logContentEvent = (await import('@/lib/audit/logger'))
      .logContentEvent as ReturnType<typeof vi.fn>;
    prisma = (await import('@/lib/db')).default as unknown as typeof prisma;
    prisma.workflowGroup.findUnique.mockResolvedValue({ id: CATALOG_ID, isActive: true });
    prisma.recordingIntake.updateMany.mockResolvedValue({ count: 1 });
    removeRecordingWebState.mockResolvedValue({
      detachedEventId: 7,
      unreleasedEventId: 7,
      metadataDeleted: 1,
      progressDeleted: 2,
      notificationsDeleted: 0,
    });
    syncCatalogGroup.mockResolvedValue({
      groupId: CATALOG_ID,
      status: 'success',
      changedSources: ['metadata'],
      rowCounts: {},
    });
  });

  afterEach(async () => {
    process.env = originalEnv;
    await fs.rm(mocks.uploadsDir, { recursive: true, force: true });
  });

  it('submits a removal job for a recording that reached the catalog', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, finishedAt: null }),
    );
    fetchJobsApi.mockResolvedValue({
      id: REMOVAL_JOB_ID,
      kind: 'INGEST',
      status: 'QUEUED',
      requested_by_id: 'admin-1',
      catalog_id: CATALOG_ID,
      payload: { intakeId: INTAKE_ID, audioHash: HASH, operation: 'remove' },
    });

    const response = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      {
        params: Promise.resolve({ intakeId: INTAKE_ID }),
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      intake: { status: 'REMOVING', jobId: REMOVAL_JOB_ID },
    });
    expect(fetchJobsApi).toHaveBeenCalledWith(
      `/catalogs/${CATALOG_ID}/ingest/removals`,
      {
        method: 'POST',
        body: {
          intakeId: INTAKE_ID,
          audioHash: HASH,
          requestedById: 'admin-1',
          idempotencyKey: expect.any(String),
        },
        schema: expect.anything(),
      },
    );
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith({
      where: { id: INTAKE_ID, status: 'SUCCEEDED' },
      data: {
        status: 'REMOVING',
        jobId: null,
        removalOperationId: expect.any(String),
        audioHash: HASH,
        errorCode: null,
        errorMessage: null,
        finishedAt: null,
        startedAt: null,
        progressStep: null,
        progressTotal: null,
        progressLabel: null,
        progressStepStartedAt: null,
      },
    });
    expect(logContentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'RECORDING_INGEST_REMOVED',
        resourceId: INTAKE_ID,
      }),
    );
  });

  it('retries catalog removal when a previous removal job was cancelled', async () => {
    const acceptedDir = await createAcceptedDir({ 'talk.mp3': 'audio' });
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({
        status: 'CANCELLED',
        jobId: JOB_ID,
        errorCode: 'worker_cancelled',
      }),
    );
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, finishedAt: null }),
    );
    fetchJobsApi.mockResolvedValue({
      id: REMOVAL_JOB_ID,
      kind: 'INGEST',
      status: 'QUEUED',
      requested_by_id: 'admin-1',
      catalog_id: CATALOG_ID,
      payload: { intakeId: INTAKE_ID, audioHash: HASH, operation: 'remove' },
    });

    const response = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      {
        params: Promise.resolve({ intakeId: INTAKE_ID }),
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      intake: { status: 'REMOVING', jobId: REMOVAL_JOB_ID },
    });
    expect(fetchJobsApi).toHaveBeenCalledWith(
      `/catalogs/${CATALOG_ID}/ingest/removals`,
      expect.objectContaining({
        body: expect.objectContaining({
          intakeId: INTAKE_ID,
          audioHash: HASH,
          idempotencyKey: expect.any(String),
        }),
      }),
    );
    await expect(fs.stat(acceptedDir)).resolves.toBeDefined();
  });

  it.each(['SUCCEEDED', 'FAILED', 'CANCELLED'] as const)(
    'recovers a null-hash %s intake from its accepted sidecar',
    async (status) => {
      const acceptedDir = await createAcceptedDir({
        'talk.mp3': 'audio',
        'talk.mp3.audiohash': `${HASH}  talk.mp3\n# besedy-audio-hash-algorithm: pcm-s16le-16000hz-mono-sha256-v1\n`,
      });
      prisma.recordingIntake.findUnique.mockResolvedValue(
        row({
          status,
          jobId: JOB_ID,
          audioHash: null,
          errorCode: status === 'CANCELLED' ? 'worker_cancelled' : null,
        }),
      );
      prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
        row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, finishedAt: null }),
      );
      fetchJobsApi.mockResolvedValue({
        id: REMOVAL_JOB_ID,
        kind: 'INGEST',
        status: 'QUEUED',
        requested_by_id: 'admin-1',
        catalog_id: CATALOG_ID,
        payload: { intakeId: INTAKE_ID, audioHash: HASH, operation: 'remove' },
      });

      const response = await removeIntake(
        adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
        { params: Promise.resolve({ intakeId: INTAKE_ID }) },
      );

      expect(response.status).toBe(200);
      expect(fetchJobsApi).toHaveBeenCalledWith(
        `/catalogs/${CATALOG_ID}/ingest/removals`,
        expect.objectContaining({
          body: expect.objectContaining({ audioHash: HASH }),
        }),
      );
      expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: INTAKE_ID, status },
          data: expect.objectContaining({
            status: 'REMOVING',
            audioHash: HASH,
          }),
        }),
      );
      await expect(fs.stat(acceptedDir)).resolves.toBeDefined();
    },
  );

  it('uses files-only cleanup when cancellation interrupted acceptance before the sidecar', async () => {
    const acceptedDir = await createAcceptedDir({ 'talk.mp3': 'audio' });
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({
        status: 'CANCELLED',
        jobId: JOB_ID,
        audioHash: null,
        errorCode: 'worker_cancelled',
      }),
    );
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: 'REMOVED', audioHash: null }),
    );

    const response = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(200);
    expect(fetchJobsApi).not.toHaveBeenCalled();
    await expect(fs.stat(acceptedDir)).rejects.toThrow();
  });

  it('leaves a malformed accepted sidecar untouched after cancellation', async () => {
    const acceptedDir = await createAcceptedDir({
      'talk.mp3': 'audio',
      'talk.mp3.audiohash': 'not-a-valid-sidecar',
    });
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({
        status: 'CANCELLED',
        jobId: JOB_ID,
        audioHash: null,
        errorCode: 'worker_cancelled',
      }),
    );

    const response = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('nothing was deleted'),
    });
    expect(fetchJobsApi).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
    await expect(fs.stat(acceptedDir)).resolves.toBeDefined();
  });

  it('leaves ambiguous accepted contents untouched after cancellation', async () => {
    const acceptedDir = await createAcceptedDir({
      'talk.mp3': 'audio',
      'other.mp3': 'other audio',
      'talk.mp3.audiohash': `${HASH}  talk.mp3\n`,
    });
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({
        status: 'CANCELLED',
        jobId: JOB_ID,
        audioHash: null,
        errorCode: 'worker_cancelled',
      }),
    );

    const response = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(409);
    expect(fetchJobsApi).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
    await expect(fs.stat(acceptedDir)).resolves.toBeDefined();
  });

  it('only deletes upload files for a rejected duplicate and never touches the existing recording', async () => {
    const rejectedDir = path.join(
      mocks.uploadsDir,
      CATALOG_ID,
      'rejected',
      INTAKE_ID,
    );
    await fs.mkdir(rejectedDir, { recursive: true });
    await fs.writeFile(path.join(rejectedDir, 'source.mp3'), 'dup');
    // REJECTED rows carry the hash of the *existing* recording they duplicated.
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'REJECTED', errorCode: 'duplicate' }),
    );
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({ status: 'REMOVED' }),
    );

    const response = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      {
        params: Promise.resolve({ intakeId: INTAKE_ID }),
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      intake: { status: 'REMOVED' },
    });
    expect(fetchJobsApi).not.toHaveBeenCalled();
    await expect(fs.stat(rejectedDir)).rejects.toThrow();
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: INTAKE_ID, status: 'REJECTED' },
        data: expect.objectContaining({ status: 'REMOVED' }),
      }),
    );
  });

  it('refuses to remove active intakes and preserves removal intent when the jobs API is down', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'RUNNING' }),
    );
    const active = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      {
        params: Promise.resolve({ intakeId: INTAKE_ID }),
      },
    );
    expect(active.status).toBe(409);

    prisma.recordingIntake.findUnique.mockResolvedValue(row());
    const { JobsApiError } = await import('@/lib/jobs-api/server');
    fetchJobsApi.mockRejectedValue(new JobsApiError('down', 503, null));
    const down = await removeIntake(
      adminRequest(`/api/admin/ingest/${INTAKE_ID}/remove`),
      {
        params: Promise.resolve({ intakeId: INTAKE_ID }),
      },
    );
    expect(down.status).toBe(502);
    const claim = prisma.recordingIntake.updateMany.mock.calls[0][0].data;
    expect(claim).toMatchObject({ status: 'REMOVING', jobId: null, removalOperationId: expect.any(String) });
    expect(prisma.recordingIntake.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      fetchJobsApi.mock.invocationCallOrder[0],
    );
    expect(fetchJobsApi.mock.calls[0][1].body.idempotencyKey).toBe(claim.removalOperationId);

    prisma.recordingIntake.findUnique.mockResolvedValue(row(claim));
    fetchJobsApi.mockResolvedValue({ id: REMOVAL_JOB_ID });
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({ ...claim, jobId: REMOVAL_JOB_ID }));
    const retry = await removeIntake(adminRequest('/api/admin/ingest/' + INTAKE_ID + '/remove'), {
      params: Promise.resolve({ intakeId: INTAKE_ID }),
    });
    expect(retry.status).toBe(200);
    expect(fetchJobsApi.mock.calls[1][1].body.idempotencyKey).toBe(claim.removalOperationId);
    expect(prisma.recordingIntake.updateMany).toHaveBeenLastCalledWith({
      where: { id: INTAKE_ID, status: 'REMOVING', removalOperationId: claim.removalOperationId, jobId: null },
      data: { jobId: REMOVAL_JOB_ID },
    });
  });

  it('applies only the matching completion before the dispatch response arrives', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'REMOVING', jobId: null, removalOperationId: JOB_ID }),
    );
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({ status: 'REMOVED', removalOperationId: JOB_ID }));
    const complete = (removalOperationId: string) => completeIngest(
      workerRequest(INTAKE_ID, { status: 'REMOVED', audioHash: HASH, removalOperationId }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );
    await complete(REMOVAL_JOB_ID);
    expect(removeRecordingWebState).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
    expect((await complete(JOB_ID)).status).toBe(200);
    expect(removeRecordingWebState).toHaveBeenCalledWith(CATALOG_ID, HASH, INTAKE_ID);
  });

  it('ignores a successful poll that outlived the removal attempt', async () => {
    prisma.recordingIntake.findMany.mockResolvedValue([
      row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID }),
    ]);
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'REMOVING', jobId: null, removalOperationId: REMOVAL_JOB_ID }),
    );
    fetchJobsApi.mockResolvedValue({
      id: REMOVAL_JOB_ID, kind: 'INGEST', status: 'SUCCEEDED',
      requested_by_id: 'admin-1', catalog_id: CATALOG_ID, payload: {},
    });
    const response = await listIntakes(new NextRequest('http://localhost/api/admin/ingest'));
    expect(response.status).toBe(200);
    expect(prisma.recordingIntake.findUnique).toHaveBeenCalled();
    expect(removeRecordingWebState).not.toHaveBeenCalled();
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
  });

  it('completes a removal by deleting web-owned state and re-syncing', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID }),
    );
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(row({ status: 'REMOVED', removalOperationId: JOB_ID }));

    const response = await completeIngest(
      workerRequest(INTAKE_ID, { status: 'REMOVED', audioHash: HASH, removalOperationId: JOB_ID }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      intake: { status: 'REMOVED' },
      removal: { unreleasedEventId: 7 },
    });
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'REMOVED', audioHash: HASH }),
      }),
    );
    expect(removeRecordingWebState).toHaveBeenCalledWith(CATALOG_ID, HASH, INTAKE_ID);
    expect(syncCatalogGroup).toHaveBeenCalledWith(CATALOG_ID);
  });

  it('keeps a removal active when web-owned cleanup fails so the worker can retry', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID }),
    );
    removeRecordingWebState.mockRejectedValue(
      new Error('database unavailable'),
    );

    const response = await completeIngest(
      workerRequest(INTAKE_ID, { status: 'REMOVED', audioHash: HASH, removalOperationId: JOB_ID }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(500);
    expect(prisma.recordingIntake.updateMany).not.toHaveBeenCalled();
    expect(syncCatalogGroup).not.toHaveBeenCalled();
  });

  it.each([JOB_ID, REMOVAL_JOB_ID])('checks operation %s on recovered removal artifacts', async (operation) => {
    const removing = row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID });
    prisma.recordingIntake.findMany.mockResolvedValue([removing]);
    prisma.recordingIntake.findUnique.mockResolvedValue(removing);
    fetchJobsApi.mockResolvedValue({
      id: REMOVAL_JOB_ID, kind: 'INGEST', status: 'FAILED',
      requested_by_id: 'admin-1', catalog_id: CATALOG_ID, payload: {},
      result: {
        protocol: 'besedy-job', version: 1, kind: 'result', attempt: 1,
        catalogId: CATALOG_ID, intakeId: INTAKE_ID,
        payload: {
          status: 'REMOVED', audioHash: HASH, removalOperationId: operation,
          errorCode: null, errorMessage: null,
        },
      },
    });

    const response = await listIntakes(new NextRequest('http://localhost/api/admin/ingest'));
    expect(response.status).toBe(200);
    expect(removeRecordingWebState).toHaveBeenCalledTimes(operation === JOB_ID ? 1 : 0);
    expect(syncCatalogGroup).toHaveBeenCalledTimes(operation === JOB_ID ? 1 : 0);
  });

  it('reconciles a REMOVING row whose worker run finished without a callback', async () => {
    const removing = row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID });
    prisma.recordingIntake.findMany.mockResolvedValue([removing]);
    prisma.recordingIntake.findUnique.mockResolvedValueOnce(removing).mockResolvedValue(
      row({ status: 'REMOVED', errorCode: 'completion_missing' }),
    );
    fetchJobsApi.mockResolvedValue({
      id: REMOVAL_JOB_ID,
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
        where: { id: INTAKE_ID, status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID },
        data: expect.objectContaining({
          status: 'REMOVED',
          errorCode: 'completion_missing',
        }),
      }),
    );
    expect(removeRecordingWebState).toHaveBeenCalledWith(CATALOG_ID, HASH, INTAKE_ID);
    expect(syncCatalogGroup).toHaveBeenCalledWith(CATALOG_ID);
  });

  it('marks a failed removal run as remove_failed and keeps the hash', async () => {
    const removing = row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID });
    prisma.recordingIntake.findMany.mockResolvedValue([removing]);
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'FAILED', errorCode: 'remove_failed' }),
    );
    fetchJobsApi.mockResolvedValue({
      id: REMOVAL_JOB_ID,
      kind: 'INGEST',
      status: 'FAILED',
      requested_by_id: 'admin-1',
      catalog_id: CATALOG_ID,
      payload: {},
      error_message: 'catalog_remove exited with code 1',
    });

    await listIntakes(new NextRequest('http://localhost/api/admin/ingest'));

    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: INTAKE_ID, status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID },
        data: expect.objectContaining({
          status: 'FAILED',
          errorCode: 'remove_failed',
        }),
      }),
    );
    expect(removeRecordingWebState).not.toHaveBeenCalled();
  });

  it('preserves the hash when the removal worker reports failure', async () => {
    prisma.recordingIntake.findUnique.mockResolvedValue(
      row({ status: 'REMOVING', jobId: REMOVAL_JOB_ID, removalOperationId: JOB_ID }),
    );
    prisma.recordingIntake.findUniqueOrThrow.mockResolvedValue(
      row({
        status: 'FAILED',
        removalOperationId: JOB_ID,
        jobId: REMOVAL_JOB_ID,
        errorCode: 'catalog_remove_failed',
      }),
    );

    const response = await completeIngest(
      workerRequest(INTAKE_ID, {
        removalOperationId: JOB_ID,
        status: 'FAILED',
        errorCode: 'catalog_remove_failed',
        errorMessage: 'remove failed',
      }),
      { params: Promise.resolve({ intakeId: INTAKE_ID }) },
    );

    expect(response.status).toBe(200);
    expect(prisma.recordingIntake.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'FAILED', audioHash: HASH }),
      }),
    );
  });
});
