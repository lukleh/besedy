import fs from 'fs/promises';
import type { Dirent } from 'fs';
import path from 'path';
import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/db';
import { assertArchiveCatalogId, assertConfiguredArchiveId } from '@/lib/archive';
import { syncCatalogGroup } from '@/lib/catalog-sync';
import { getUploadsDir } from '@/lib/config';
import {
  ingestJobSchema,
  ingestResultRecordSchema,
  type IngestJob,
} from '@/lib/jobs-api/schemas';
import {
  fetchJobsApi,
  JobsApiConfigurationError,
  JobsApiError,
} from '@/lib/jobs-api/server';
import { HashSchema } from '@/lib/validation/schemas';
import { assignIntakeEvent } from './event';
import { removeRecordingWebState } from './removal';
import type { RecordingIntakeDto, RecordingIntakeStatus } from './types';

const DEFAULT_CHUNK_BYTES = 50 * 1000 * 1000;
const DEFAULT_MAX_UPLOAD_BYTES = 4 * 1000 * 1000 * 1000;
const MAX_RECONCILED_JOBS = 10;
const SHARED_INTAKE_DIR_MODE = 0o2770;

export const INTAKE_INCLUDE = {
  workflowGroup: { select: { label: true } },
  requestedBy: { select: { id: true, name: true, email: true } },
  location: { select: { name: true } },
  recorder: { select: { name: true } },
} satisfies Prisma.RecordingIntakeInclude;

export type IntakeRow = Prisma.RecordingIntakeGetPayload<{
  include: typeof INTAKE_INCLUDE;
}>;

/** Progress fields reset when a row starts a new worker run. */
export const CLEARED_PROGRESS = {
  startedAt: null,
  progressStep: null,
  progressTotal: null,
  progressLabel: null,
  progressStepStartedAt: null,
} satisfies Prisma.RecordingIntakeUpdateManyMutationInput;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getIngestChunkBytes(): number {
  return positiveIntFromEnv('INGEST_CHUNK_BYTES', DEFAULT_CHUNK_BYTES);
}

export function getIngestMaxUploadBytes(): number {
  return positiveIntFromEnv(
    'INGEST_MAX_UPLOAD_BYTES',
    DEFAULT_MAX_UPLOAD_BYTES,
  );
}

export function resolveIntakeIncomingDir(
  catalogId: string,
  intakeId: string,
): string {
  assertConfiguredArchiveId(catalogId);
  return path.join(getUploadsDir(), catalogId, 'incoming', intakeId);
}

export function resolveIntakeAcceptedDir(
  catalogId: string,
  intakeId: string,
): string {
  assertConfiguredArchiveId(catalogId);
  return path.join(getUploadsDir(), catalogId, 'accepted', intakeId);
}

export function resolveIntakeFilePath(row: {
  workflowGroupId: string;
  id: string;
  storedFilename: string;
}): string {
  return path.join(
    resolveIntakeIncomingDir(row.workflowGroupId, row.id),
    row.storedFilename,
  );
}

export function resolveIntakeChunksDir(row: {
  workflowGroupId: string;
  id: string;
}): string {
  return path.join(
    resolveIntakeIncomingDir(row.workflowGroupId, row.id),
    '.chunks',
  );
}

export function resolveIntakeChunkPath(
  row: { workflowGroupId: string; id: string },
  index: number,
): string {
  return path.join(resolveIntakeChunksDir(row), `${index}.part`);
}

/**
 * Create the intake directory so that the host ingest worker (a different UID
 * than the web container) can later move the file out and create sibling
 * directories. The uploads root is expected to carry a shared group and the
 * setgid bit. `mkdir`'s mode is masked by the umask, so every level below the
 * root is chmod'ed explicitly; levels owned by another user are left alone.
 */
export async function ensureSharedIntakeDir(
  catalogId: string,
  intakeId: string,
): Promise<string> {
  await assertArchiveCatalogId(catalogId);
  const root = getUploadsDir();
  const dir = resolveIntakeIncomingDir(catalogId, intakeId);
  await fs.mkdir(dir, { recursive: true, mode: SHARED_INTAKE_DIR_MODE });
  const relative = path.relative(root, dir).split(path.sep);
  let current = root;
  for (const segment of relative) {
    current = path.join(current, segment);
    await fs.chmod(current, SHARED_INTAKE_DIR_MODE).catch(() => undefined);
  }
  const chunksDir = path.join(dir, '.chunks');
  await fs.mkdir(chunksDir, { mode: SHARED_INTAKE_DIR_MODE });
  await fs.chmod(chunksDir, SHARED_INTAKE_DIR_MODE).catch(() => undefined);
  return dir;
}

export async function removeIntakeDir(
  catalogId: string,
  intakeId: string,
): Promise<void> {
  await assertArchiveCatalogId(catalogId);
  await fs.rm(resolveIntakeIncomingDir(catalogId, intakeId), {
    recursive: true,
    force: true,
  });
}

/** Remove the incoming, accepted and rejected directories of one intake. */
export async function removeAllIntakeDirs(
  catalogId: string,
  intakeId: string,
): Promise<void> {
  await assertArchiveCatalogId(catalogId);
  const root = path.join(getUploadsDir(), catalogId);
  await Promise.all(
    ['incoming', 'accepted', 'rejected'].map((bucket) =>
      fs.rm(path.join(/* turbopackIgnore: true */ root, bucket, intakeId), {
        recursive: true,
        force: true,
      }),
    ),
  );
}

export class AcceptedIntakeIdentityError extends Error {
  constructor() {
    super('Accepted recording identity could not be recovered safely');
    this.name = 'AcceptedIntakeIdentityError';
  }
}

/**
 * Recover the canonical audio hash after an ingest was cancelled without a
 * completion report. `accept_file` publishes this sidecar atomically before
 * `catalog_add` can start, so its presence is the durable hand-off marker.
 *
 * A lone source file means cancellation interrupted `accept_file` before that
 * hand-off and is therefore still safe for files-only cleanup. Any other
 * non-empty shape is ambiguous and must not be deleted automatically.
 */
export async function recoverAcceptedIntakeAudioHash(
  catalogId: string,
  intakeId: string,
): Promise<string | null> {
  const acceptedDir = resolveIntakeAcceptedDir(catalogId, intakeId);
  let entries: Dirent<string>[];
  try {
    entries = await fs.readdir(acceptedDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  const visible = entries.filter((entry) => !entry.name.startsWith('.'));
  if (visible.length === 0) return null;

  const sources = visible.filter(
    (entry) => entry.isFile() && !entry.name.endsWith('.audiohash'),
  );
  const sidecars = visible.filter(
    (entry) => entry.isFile() && entry.name.endsWith('.audiohash'),
  );
  if (visible.length === 1 && sources.length === 1 && sidecars.length === 0) {
    return null;
  }
  if (
    visible.length !== 2 ||
    sources.length !== 1 ||
    sidecars.length !== 1 ||
    sidecars[0].name !== `${sources[0].name}.audiohash`
  ) {
    throw new AcceptedIntakeIdentityError();
  }

  const content = await fs.readFile(
    path.join(acceptedDir, sidecars[0].name),
    'utf8',
  );
  const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
  const match = /^([a-f0-9]{64})\s{2}(.+)$/i.exec(firstLine);
  const parsedHash = HashSchema.safeParse(match?.[1]);
  if (!match || match[2] !== sources[0].name || !parsedHash.success) {
    throw new AcceptedIntakeIdentityError();
  }
  return parsedHash.data.toLowerCase();
}

export function serializeIntake(
  row: IntakeRow,
  extra?: { prefectStateName?: string | null; jobStateUnavailable?: boolean },
): RecordingIntakeDto {
  return {
    id: row.id,
    catalogId: row.workflowGroupId,
    catalogLabel: row.workflowGroup?.label ?? null,
    originalFilename: row.originalFilename,
    sizeBytes: Number(row.expectedSizeBytes),
    receivedBytes: Number(row.receivedBytes),
    mimeType: row.mimeType,
    status: row.status,
    jobId: row.jobId,
    audioHash: row.audioHash,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    requestedBy: row.requestedBy
      ? {
          id: row.requestedBy.id,
          name: row.requestedBy.name,
          email: row.requestedBy.email,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    progressStep: row.progressStep,
    progressTotal: row.progressTotal,
    progressLabel: row.progressLabel,
    progressStepStartedAt: row.progressStepStartedAt
      ? row.progressStepStartedAt.toISOString()
      : null,
    locationId: row.locationId,
    locationName: row.location?.name ?? null,
    dateYear: row.dateYear,
    dateMonth: row.dateMonth,
    dateDay: row.dateDay,
    eventId: row.eventId,
    recorderId: row.recorderId,
    recorderName: row.recorder?.name ?? null,
    prefectStateName: extra?.prefectStateName ?? null,
    jobStateUnavailable: extra?.jobStateUnavailable ?? false,
  };
}

interface TerminalUpdate {
  status: RecordingIntakeStatus;
  audioHash?: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** When the worker run ended (jobs API `finished_at`); defaults to now. */
  finishedAt?: string | null;
}

/** Callbacks and recovered artifacts must describe the same operation. */
export function matchesIntakeOperation(
  row: IntakeRow,
  report: { status: string; removalOperationId?: string; audioHash?: string | null },
): boolean {
  if ((row.removalOperationId ?? null) !== (report.removalOperationId ?? null)) return false;
  if (row.status !== 'REMOVING') return report.status !== 'REMOVED' || row.status === 'REMOVED';
  return !!row.removalOperationId &&
    (report.status === 'FAILED' || report.status === 'REMOVED') &&
    (!report.audioHash || report.audioHash.toLowerCase() === row.audioHash);
}

/**
 * Apply an update only if the row is still in the status this poll observed,
 * so a completion callback that landed in between is never overwritten.
 * Returns the fresh row either way.
 */
async function transitionIntake(
  row: IntakeRow,
  data: Prisma.RecordingIntakeUpdateManyMutationInput,
): Promise<IntakeRow> {
  await assertArchiveCatalogId(row.workflowGroupId);
  await prisma.recordingIntake.updateMany({
    where: { id: row.id, status: row.status, jobId: row.jobId, removalOperationId: row.removalOperationId },
    data,
  });
  const fresh = await prisma.recordingIntake.findUnique({
    where: { id: row.id },
    include: INTAKE_INCLUDE,
  });
  return fresh ?? row;
}

function terminalData(
  update: TerminalUpdate,
): Prisma.RecordingIntakeUpdateManyMutationInput {
  return {
    status: update.status,
    ...(update.audioHash !== undefined ? { audioHash: update.audioHash } : {}),
    errorCode: update.errorCode,
    errorMessage: update.errorMessage,
    finishedAt: parseFinishedAt(update.finishedAt),
  };
}

function parseFinishedAt(value: string | null | undefined): Date {
  const parsed = value ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
}

/** Apply a terminal outcome the worker produced but could not deliver itself. */
async function applyOutcome(
  row: IntakeRow,
  outcome: TerminalUpdate,
): Promise<IntakeRow> {
  let resolvedOutcome = outcome;
  if (outcome.status === 'REMOVED') {
    // The jobs request may have outlived this attempt. Verify ownership
    // again before destructive cleanup, not only at the terminal update.
    const current = await prisma.recordingIntake.findUnique({
      where: { id: row.id },
      include: INTAKE_INCLUDE,
    });
    if (!current || current.status !== 'REMOVING' || !current.removalOperationId ||
        current.removalOperationId !== row.removalOperationId || current.jobId !== row.jobId) {
      return current ?? row;
    }
    const audioHash = current.audioHash;
    if (audioHash) {
      await removeRecordingWebState(row.workflowGroupId, audioHash, row.id);
    }
  }
  let eventId: number | null | undefined;
  if (outcome.status === 'REMOVED' || outcome.status === 'SUCCEEDED') {
    const sync = await syncCatalogGroup(row.workflowGroupId);
    if (sync.status === 'error') {
      resolvedOutcome = {
        ...outcome,
        errorCode: 'sync_failed',
        errorMessage: joinMessages(
          outcome.errorMessage,
          `Catalog sync failed: ${sync.error ?? 'unknown error'}`,
        ),
      };
    } else if (outcome.status === 'SUCCEEDED') {
      const audioHash = outcome.audioHash ?? row.audioHash;
      if (audioHash) {
        const event = await assignIntakeEvent(row, audioHash);
        eventId = event.eventId;
        resolvedOutcome = {
          ...outcome,
          errorCode: outcome.errorCode ?? event.errorCode,
          errorMessage: joinMessages(outcome.errorMessage, event.errorMessage),
        };
      }
    }
  }
  return transitionIntake(row, {
    ...terminalData(resolvedOutcome),
    ...(eventId !== undefined ? { eventId } : {}),
  });
}

function joinMessages(...messages: (string | null | undefined)[]): string | null {
  const joined = messages
    .filter((message): message is string => Boolean(message))
    .join('\n')
    .slice(0, 4000);
  return joined || null;
}

async function applyJobState(
  row: IntakeRow,
  job: IngestJob,
): Promise<IntakeRow> {
  const removing = row.status === 'REMOVING';
  // A poll can end a run long after it stopped; keep the run's own end time
  // so the row's duration is the run's, not the time until someone looked.
  const finishedAt = job.finished_at ?? null;
  if (job.status === 'RUNNING') {
    return row.status === 'QUEUED'
      ? transitionIntake(row, { status: 'RUNNING' })
      : row;
  }
  if (job.status === 'QUEUED') {
    return row;
  }
  if (job.status === 'CANCELLED') {
    return transitionIntake(
      row,
      terminalData({
        status: 'CANCELLED',
        errorCode: 'worker_cancelled',
        errorMessage: job.error_message ?? null,
        finishedAt,
      }),
    );
  }
  if (job.status === 'FAILED') {
    const undelivered = ingestResultRecordSchema.safeParse(job.result);
    if (
      undelivered.success &&
      undelivered.data.catalogId === row.workflowGroupId &&
      undelivered.data.intakeId === row.id &&
      matchesIntakeOperation(row, undelivered.data.payload)
    ) {
      return applyOutcome(row, { ...undelivered.data.payload, finishedAt });
    }
    return transitionIntake(
      row,
      terminalData({
        status: 'FAILED',
        errorCode: removing ? 'remove_failed' : 'worker_failed',
        errorMessage: job.error_message ?? null,
        finishedAt,
      }),
    );
  }
  // SUCCEEDED without a completion callback: the row was clobbered or the
  // callback was rejected. The work most likely completed, so finish the web
  // side (sync, or removal cleanup) and flag the gap for the operator.
  return applyOutcome(row, {
    status: removing ? 'REMOVED' : 'SUCCEEDED',
    audioHash: row.audioHash,
    errorCode: 'completion_missing',
    errorMessage:
      'The worker finished but its completion report never arrived; the catalog was re-synced.',
    finishedAt,
  });
}

export interface ReconciledIntake {
  row: IntakeRow;
  prefectStateName: string | null;
  /** An active row whose job state could not be read this time. */
  jobStateUnavailable: boolean;
}

/**
 * Overlay live Prefect state onto queued/running intakes. The worker reports
 * success/rejection itself; this catches crashes, cancellations and lost
 * callbacks so rows do not stay active forever.
 */
export async function reconcileActiveIntakes(
  rows: IntakeRow[],
): Promise<ReconciledIntake[]> {
  for (const catalogId of new Set(rows.map((row) => row.workflowGroupId))) {
    await assertArchiveCatalogId(catalogId);
  }
  const results: ReconciledIntake[] = rows.map((row) => ({
    row,
    prefectStateName: null,
    jobStateUnavailable: false,
  }));
  const active = results
    .filter(
      ({ row }) =>
        (row.status === 'QUEUED' ||
          row.status === 'RUNNING' ||
          row.status === 'REMOVING') &&
        row.jobId,
    )
    .slice(0, MAX_RECONCILED_JOBS);

  for (const entry of active) {
    const jobId = entry.row.jobId as string;
    let job: IngestJob;
    try {
      job = await fetchJobsApi(`/jobs/${encodeURIComponent(jobId)}`, {
        schema: ingestJobSchema,
      });
    } catch (error) {
      if (error instanceof JobsApiConfigurationError) {
        for (const unchecked of active) unchecked.jobStateUnavailable = true;
        return results;
      }
      if (error instanceof JobsApiError && error.status === 404) {
        entry.row = await transitionIntake(
          entry.row,
          terminalData({
            status: 'FAILED',
            errorCode: 'job_missing',
            errorMessage: 'The ingest job no longer exists in Prefect.',
          }),
        );
      } else {
        entry.jobStateUnavailable = true;
      }
      continue;
    }

    entry.prefectStateName = job.prefectStateName ?? null;
    entry.row = await applyJobState(entry.row, job);
  }

  return results;
}
