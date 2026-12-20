"use client";

import {
  ApiError,
  SchemaValidationError,
  fetchJson,
  redirectToSignIn,
} from "@/lib/api/fetch-json";
import { createClientLogger } from "@/lib/log/client";
import { notifyWebVersionObserver } from "@/lib/service-worker/runtime";
import { normalizeWebVersion } from "@/lib/service-worker/version";
import {
  type ChunkUploadResponse,
  chunkUploadResponseSchema,
  createUploadResponseSchema,
  finalizeUploadResponseSchema,
  type RecordingIntakeDto,
} from "./types";

/** Where and when the recording took place; the event is created from them. */
export interface UploadRecordingEvent {
  locationId: number;
  dateYear: number;
  dateMonth: number | null;
  dateDay: number | null;
}

export interface UploadRecordingOptions {
  catalogId: string;
  file: File;
  event?: UploadRecordingEvent | null;
  recorderId?: number | null;
  /** Shared by the files of one upload, so later files join the first one's event. */
  uploadBatchId?: string | null;
  targetEventId?: number | null;
  createDistinctEvent?: boolean;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

const CHUNK_RETRY_LIMIT = 1;

const logger = createClientLogger("uploadRecording");

function isRetryable(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status >= 500 && error.status < 600;
  }
  return error instanceof TypeError;
}

/**
 * The server tells a client that resends an already committed (or skipped)
 * index which chunk it expects next; resume from there instead of failing.
 */
function expectedIndexFromConflict(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const payload = error.payload;
  if (payload && typeof payload === "object" && "expectedIndex" in payload) {
    const value = (payload as { expectedIndex: unknown }).expectedIndex;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      return value;
    }
  }
  return null;
}

function parseJsonBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * PUT one chunk with XMLHttpRequest, because fetch reports no upload progress.
 * Errors mirror fetchJson: non-2xx responses become ApiError (with the parsed
 * payload, so 409 skip-ahead works) and network failures become TypeError.
 * Responses also report the deployed web version, as fetchJson's do.
 */
function putChunk(
  intakeId: string,
  index: number,
  blob: Blob,
  onSent: (loadedBytes: number) => void
): Promise<ChunkUploadResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(
      "PUT",
      `/api/admin/ingest/uploads/${encodeURIComponent(intakeId)}/chunks/${index}`
    );
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => onSent(event.loaded);
    xhr.onerror = () => reject(new TypeError("Network request failed"));
    xhr.onabort = () => reject(new TypeError("Network request aborted"));
    xhr.onload = () => {
      try {
        const webVersion = normalizeWebVersion(
          xhr.getResponseHeader("X-Web-Version")
        );
        if (webVersion) {
          notifyWebVersionObserver(webVersion);
        }
      } catch (error) {
        // Observing the deployed web version must never break an upload.
        logger.warn("Failed to notify web-version observer", { error });
      }
      const payload = parseJsonBody(xhr.responseText);
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 401) {
          redirectToSignIn();
        }
        const message =
          (payload as { error?: string } | null)?.error ||
          xhr.statusText ||
          "Request failed";
        reject(new ApiError(message, xhr.status, payload));
        return;
      }
      const parsed = chunkUploadResponseSchema.safeParse(payload);
      if (!parsed.success) {
        reject(
          new SchemaValidationError("Invalid response payload", payload, parsed.error.issues)
        );
        return;
      }
      resolve(parsed.data);
    };
    xhr.send(blob);
  });
}

async function abortUpload(intakeId: string): Promise<void> {
  try {
    await fetch(`/api/admin/ingest/uploads/${encodeURIComponent(intakeId)}`, {
      method: "DELETE",
    });
  } catch {
    // Best effort: the server keeps the row as UPLOADING for manual cleanup.
  }
}

export async function finalizeUpload(intakeId: string): Promise<RecordingIntakeDto> {
  try {
    const finalized = await fetchJson(
      `/api/admin/ingest/uploads/${encodeURIComponent(intakeId)}/finalize`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        schema: finalizeUploadResponseSchema,
      }
    );
    return finalized.intake;
  } catch (error) {
    // Assembly and size checks return 400 before dispatch. A lost response
    // may mean the worker already has the file, so leave it for retry.
    if (error instanceof ApiError && error.status === 400) await abortUpload(intakeId);
    throw error;
  }
}

/**
 * Upload one recording in sequential chunks and submit it for ingest.
 * Chunking keeps every request well under proxy body limits (Cloudflare caps
 * proxied uploads at 100 MB) while recordings routinely exceed that.
 */
export async function uploadRecording({
  catalogId,
  file,
  event,
  recorderId,
  uploadBatchId,
  targetEventId,
  createDistinctEvent,
  onProgress,
}: UploadRecordingOptions): Promise<RecordingIntakeDto> {
  const created = await fetchJson("/api/admin/ingest/uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      catalogId,
      filename: file.name,
      sizeBytes: file.size,
      mimeType: file.type || null,
      ...(event ?? {}),
      ...(recorderId != null ? { recorderId } : {}),
      ...(uploadBatchId ? { uploadBatchId } : {}),
      ...(targetEventId != null ? { targetEventId } : {}),
      ...(createDistinctEvent ? { createDistinctEvent: true } : {}),
    }),
    schema: createUploadResponseSchema,
  });

  const { intakeId, chunkSizeBytes } = created;
  const totalChunks = Math.ceil(file.size / chunkSizeBytes);
  const reportProgress = (sentBytes: number) =>
    onProgress?.(Math.min(sentBytes, file.size), file.size);
  reportProgress(0);

  let index = 0;
  try {
    while (index < totalChunks) {
      const offset = index * chunkSizeBytes;
      const blob = file.slice(offset, Math.min(offset + chunkSizeBytes, file.size));
      let attempt = 0;
      for (;;) {
        try {
          // Bytes the browser has sent, not bytes the server has stored yet.
          await putChunk(intakeId, index, blob, (loaded) =>
            reportProgress(offset + Math.min(loaded, blob.size))
          );
          index += 1;
          break;
        } catch (error) {
          const expectedIndex = expectedIndexFromConflict(error);
          if (expectedIndex !== null && expectedIndex > index && expectedIndex <= totalChunks) {
            // Our previous attempt was committed after all; skip ahead.
            index = expectedIndex;
            break;
          }
          if (attempt >= CHUNK_RETRY_LIMIT || !isRetryable(error)) {
            throw error;
          }
          attempt += 1;
          // The retry resends the whole chunk, so restart the bar at its start.
          reportProgress(offset);
        }
      }
      reportProgress(index * chunkSizeBytes);
    }
  } catch (error) {
    await abortUpload(intakeId);
    throw error;
  }

  return finalizeUpload(intakeId);
}
