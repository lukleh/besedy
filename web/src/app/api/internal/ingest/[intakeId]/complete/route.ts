import { assertArchiveCatalogId } from '@/lib/archive';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import prisma from '@/lib/db';
import {
  handlePrismaError,
  notFound,
  validateParams,
  validateRequestBody,
} from '@/lib/api';
import { syncCatalogGroup, type CatalogSyncResult } from '@/lib/catalog-sync';
import { authorizeJobServiceRequest } from '@/lib/security/job-service-auth';
import { CuidSchema, HashSchema } from '@/lib/validation/schemas';
import { removeRecordingWebState } from '@/lib/ingest/removal';
import { assignIntakeEvent, type IntakeEventOutcome } from '@/lib/ingest/event';
import { INTAKE_INCLUDE, type IntakeRow, matchesIntakeOperation, serializeIntake } from '@/lib/ingest/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const IntakeParamSchema = z.object({ intakeId: CuidSchema });

const CompletionSchema = z.object({
  removalOperationId: z.string().uuid().optional(),
  status: z.enum(['SUCCEEDED', 'REJECTED', 'FAILED', 'REMOVED']),
  audioHash: HashSchema.nullable().optional(),
  errorCode: z.string().trim().max(100).nullable().optional(),
  errorMessage: z.string().trim().max(4000).nullable().optional(),
});

const TERMINAL_STATUSES = new Set([
  'SUCCEEDED',
  'REJECTED',
  'FAILED',
  'CANCELLED',
  'REMOVED',
]);

/**
 * The event a post-ingest command may act on: only one this recording created
 * (it is the event's primary). A recording that joined an existing event gets
 * none, so an event command such as artwork runs once per event.
 */
async function loadPostIngestEventId(
  catalogId: string,
  audioHash: string | null,
  eventId: number | null,
): Promise<number | null> {
  if (!audioHash || eventId == null) return null;
  const assignment = await prisma.catalogEventRecording.findUnique({
    where: { workflowGroupId_audioHash: { workflowGroupId: catalogId, audioHash } },
    select: { eventId: true, isPrimary: true },
  });
  return assignment?.eventId === eventId && assignment.isPrimary ? eventId : null;
}

async function loadPostIngestCommand(catalogId: string): Promise<string | null> {
  const group = await prisma.workflowGroup.findUnique({
    where: { id: catalogId },
    select: { ingestPostCommand: true },
  });
  return group?.ingestPostCommand ?? null;
}

// A concurrent poll or repeated callback may have finished the operation.
// Preserve the command only for a matching, successful ingest.
async function alreadyFinal(intake: IntakeRow, report: z.infer<typeof CompletionSchema>) {
  const runCommand = matchesIntakeOperation(intake, report) &&
    report.status === 'SUCCEEDED' && intake.status === 'SUCCEEDED';
  return NextResponse.json({
    ok: true,
    alreadyFinal: true,
    intake: serializeIntake(intake),
    postIngestCommand: runCommand ? await loadPostIngestCommand(intake.workflowGroupId) : null,
    postIngestEventId: runCommand
      ? await loadPostIngestEventId(intake.workflowGroupId, intake.audioHash, intake.eventId)
      : null,
  });
}

interface RouteParams {
  params: Promise<{ intakeId: string }>;
}

/**
 * POST /api/internal/ingest/:intakeId/complete
 * Called by the host ingest worker when a flow run finishes. On success the
 * catalog projection is re-synced so the new recording appears immediately and
 * its event is created from the place and date entered on upload; on
 * REMOVED the web-owned rows for the recording are deleted before the re-sync.
 * Idempotent: a terminal intake accepts repeated reports without re-syncing.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const authError = authorizeJobServiceRequest(request);
    if (authError) return authError;

    const paramsResult = validateParams(await params, IntakeParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const { intakeId } = paramsResult.data;

    const bodyResult = await validateRequestBody(request, CompletionSchema);
    if (!bodyResult.success) return bodyResult.response;
    const { status, audioHash, errorCode, errorMessage } = bodyResult.data;

    const intake = await prisma.recordingIntake.findUnique({
      where: { id: intakeId },
      include: INTAKE_INCLUDE,
    });
    if (!intake) return notFound('intake');
    await assertArchiveCatalogId(intake.workflowGroupId);

    if (!matchesIntakeOperation(intake, bodyResult.data) || TERMINAL_STATUSES.has(intake.status)) {
      return alreadyFinal(intake, bodyResult.data);
    }

    // Finish side effects before making the intake terminal. If cleanup or
    // sync throws, the worker's retry sees the active row and safely retries
    // the idempotent work instead of treating a half-finished removal as done.
    const resolvedHash = audioHash ? audioHash.toLowerCase() : intake.audioHash;
    let sync: CatalogSyncResult | null = null;
    let removal = null;
    if (status === 'REMOVED') {
      if (resolvedHash) {
        removal = await removeRecordingWebState(
          intake.workflowGroupId,
          resolvedHash,
          intake.id,
        );
      }
      sync = await syncCatalogGroup(intake.workflowGroupId);
    }
    let event: IntakeEventOutcome | null = null;
    if (status === 'SUCCEEDED') {
      sync = await syncCatalogGroup(intake.workflowGroupId);
      // The event needs the synced catalog row of the new recording.
      if (sync.status !== 'error' && resolvedHash) {
        event = await assignIntakeEvent(intake, resolvedHash);
      }
    }

    const syncError =
      sync?.status === 'error'
        ? `Catalog sync failed: ${sync.error ?? 'unknown error'}`
        : null;
    const resolvedErrorMessage = [errorMessage, syncError, event?.errorMessage]
      .filter((message): message is string => Boolean(message))
      .join('\n')
      .slice(0, 4000);
    // Polling may advance QUEUED to RUNNING while the catalog sync runs.
    const transition = await prisma.recordingIntake.updateMany({
      where: {
        id: intake.id,
        removalOperationId: intake.removalOperationId,
        status: intake.status === 'REMOVING' ? 'REMOVING' : { in: ['QUEUED', 'RUNNING'] },
      },
      data: {
        status,
        audioHash:
          status === 'REMOVED' || status === 'FAILED'
            ? resolvedHash
            : audioHash
              ? audioHash.toLowerCase()
              : null,
        errorCode: syncError ? 'sync_failed' : (errorCode ?? event?.errorCode ?? null),
        errorMessage: resolvedErrorMessage || null,
        finishedAt: new Date(),
        ...(event ? { eventId: event.eventId } : {}),
      },
    });
    const updated = await prisma.recordingIntake.findUniqueOrThrow({
      where: { id: intake.id },
      include: INTAKE_INCLUDE,
    });
    if (!transition.count || !matchesIntakeOperation(updated, bodyResult.data)) {
      return alreadyFinal(updated, bodyResult.data);
    }

    const postIngestCommand =
      status === 'SUCCEEDED' ? await loadPostIngestCommand(intake.workflowGroupId) : null;
    const postIngestEventId =
      status === 'SUCCEEDED'
        ? await loadPostIngestEventId(updated.workflowGroupId, updated.audioHash, updated.eventId)
        : null;

    return NextResponse.json({
      ok: sync ? sync.status !== 'error' : true,
      alreadyFinal: false,
      intake: serializeIntake(updated),
      sync,
      removal,
      postIngestCommand,
      postIngestEventId,
    });
  } catch (error) {
    return handlePrismaError(error, 'recording ingest completion', 'update');
  }
}
