import { z } from "zod";
import { RecordingIntakeStatus as PrismaRecordingIntakeStatus } from "@/generated/prisma/enums";

export const recordingIntakeStatusSchema = z.nativeEnum(PrismaRecordingIntakeStatus);

export type RecordingIntakeStatus = z.infer<typeof recordingIntakeStatusSchema>;

export const INGEST_ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp3",
  ".wav",
  ".flac",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".webm",
  ".mp4",
  ".mkv",
]);

/**
 * The lower-cased extension of `filename` if the upload API accepts it, else
 * null. Shared by the upload route and the page's drop filter so both apply
 * the same rule; the filename is trimmed like the route's request schema does.
 */
export function getAllowedIngestExtension(filename: string): string | null {
  const name = filename.trim();
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = base.slice(dot).toLowerCase();
  return INGEST_ALLOWED_EXTENSIONS.has(extension) ? extension : null;
}

/**
 * Error code of an `UPLOADING` row whose submit was attempted but not
 * confirmed: a run may exist. Submitting again is safe, discarding is not.
 */
export const SUBMIT_UNCONFIRMED = "submit_unconfirmed";

/** Every error the page has words for. The worker can also report others. */
export const INGEST_ERROR_CODES = [
  "duplicate",
  SUBMIT_UNCONFIRMED,
  "submit_failed",
  "undecodable_audio",
  "intake_missing",
  "intake_invalid",
  "catalog_missing",
  "accepted_exists",
  "catalog_add_failed",
  "run_pipeline_failed",
  "ingest_failed",
  "worker_failed",
  "worker_cancelled",
  "job_missing",
  "completion_missing",
  "remove_failed",
  "derived_refresh_failed",
  "sync_failed",
  "event_exists",
  "event_not_created",
  "metadata_not_saved",
] as const;

/** Statuses the worker can still advance; only these are worth polling for. */
export const ACTIVE_INTAKE_STATUSES: readonly RecordingIntakeStatus[] = [
  "QUEUED",
  "RUNNING",
  "REMOVING",
];

export const recordingIntakeSchema = z.object({
  id: z.string().min(1),
  catalogId: z.string().min(1),
  catalogLabel: z.string().nullable(),
  originalFilename: z.string(),
  sizeBytes: z.number(),
  receivedBytes: z.number(),
  mimeType: z.string().nullable(),
  status: recordingIntakeStatusSchema,
  jobId: z.string().nullable(),
  audioHash: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  requestedBy: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
    })
    .nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  startedAt: z.string().nullable().optional(),
  progressStep: z.number().int().nullable().optional(),
  progressTotal: z.number().int().nullable().optional(),
  progressLabel: z.string().nullable().optional(),
  progressStepStartedAt: z.string().nullable().optional(),
  locationId: z.number().int().nullable().optional(),
  locationName: z.string().nullable().optional(),
  dateYear: z.number().int().nullable().optional(),
  dateMonth: z.number().int().nullable().optional(),
  dateDay: z.number().int().nullable().optional(),
  eventId: z.number().int().nullable().optional(),
  recorderId: z.number().int().nullable().optional(),
  recorderName: z.string().nullable().optional(),
  prefectStateName: z.string().nullable().optional(),
  jobStateUnavailable: z.boolean().optional(),
});

export type RecordingIntakeDto = z.infer<typeof recordingIntakeSchema>;

export const recordingIntakeListSchema = z.object({
  intakes: z.array(recordingIntakeSchema),
});

/**
 * What somebody who only reads the results gets: no error message, address,
 * job or storage detail. An error the page has no words for is "unknown".
 */
export const uploadResultSchema = z.object({
  id: z.string().min(1),
  originalFilename: z.string(),
  sizeBytes: z.number(),
  status: recordingIntakeStatusSchema,
  /** The state could not be checked this time, so it may be out of date. */
  statusUnconfirmed: z.boolean(),
  errorCode: z.enum([...INGEST_ERROR_CODES, "unknown"]).nullable(),
  /** Null also when there is no such recording to open. */
  audioHash: z.string().nullable(),
  eventId: z.number().int().nullable(),
  uploaderName: z.string().nullable(),
  recorderName: z.string().nullable(),
  locationName: z.string().nullable(),
  dateYear: z.number().int().nullable(),
  dateMonth: z.number().int().nullable(),
  dateDay: z.number().int().nullable(),
  createdAt: z.string(),
});

export type UploadResult = z.infer<typeof uploadResultSchema>;

export const uploadResultListSchema = z.object({
  intakes: z.array(uploadResultSchema),
});

export const createUploadResponseSchema = z.object({
  intakeId: z.string().min(1),
  chunkSizeBytes: z.number().int().positive(),
});

export type CreateUploadResponse = z.infer<typeof createUploadResponseSchema>;

export const chunkUploadResponseSchema = z.object({
  intakeId: z.string().min(1),
  receivedBytes: z.number(),
  receivedChunks: z.number().int(),
});

export type ChunkUploadResponse = z.infer<typeof chunkUploadResponseSchema>;

export const finalizeUploadResponseSchema = z.object({
  intake: recordingIntakeSchema,
});

export function isActiveIntakeStatus(status: RecordingIntakeStatus): boolean {
  return ACTIVE_INTAKE_STATUSES.includes(status);
}

export const REMOVABLE_INTAKE_STATUSES: readonly RecordingIntakeStatus[] = [
  "SUCCEEDED",
  "FAILED",
  "REJECTED",
  "CANCELLED",
];

export function isRemovableIntakeStatus(status: RecordingIntakeStatus): boolean {
  return REMOVABLE_INTAKE_STATUSES.includes(status);
}
