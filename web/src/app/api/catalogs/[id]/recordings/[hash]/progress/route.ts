import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import prisma from '@/lib/db';
import {
  type CatalogRecordingRouteAccessContext,
  requireCatalogRecordingAccess,
  resolveCatalogRecordingRouteAccess,
} from '@/lib/access/catalog-recording-route-access';
import {
  handlePrismaError,
  validateMutationSource,
  validateParams,
  validateRequestBody,
} from '@/lib/api';
import { isAtPlaybackEnd } from '@/lib/playback-progress';
import { CatalogHashParamSchema } from '@/lib/validation/schemas';

export const dynamic = 'force-dynamic';

// The player also saves when its page closes or its tab is hidden, which
// re-sends a position the row already has. The admin users list reads
// updated_at as the last time a user played something, so such a save must
// leave the row untouched. Media elements can report a restored position
// with float noise, hence the tolerance.
const UNCHANGED_PROGRESS_TOLERANCE_SEC = 0.5;

function isUnchangedProgress(
  existing: { positionSec: number; durationSec: number | null },
  positionSec: number,
  durationSec: number | null,
): boolean {
  if (
    Math.abs(existing.positionSec - positionSec) >=
    UNCHANGED_PROGRESS_TOLERANCE_SEC
  ) {
    return false;
  }
  if (durationSec === null) return true;
  return (
    existing.durationSec !== null &&
    Math.abs(existing.durationSec - durationSec) <
      UNCHANGED_PROGRESS_TOLERANCE_SEC
  );
}

interface RouteParams {
  params: Promise<{ id: string; hash: string }>;
}

const playbackProgressBodySchema = z.object({
  positionSec: z
    .number()
    .finite()
    .min(0)
    .max(60 * 60 * 24 * 30),
  durationSec: z
    .number()
    .finite()
    .positive()
    .max(60 * 60 * 24 * 30)
    .nullable(),
  completed: z.boolean().optional().default(false),
});

async function resolveAccess(
  request: NextRequest,
  params: RouteParams['params'],
): Promise<
  { response: NextResponse } | { access: CatalogRecordingRouteAccessContext }
> {
  const paramsResult = validateParams(await params, CatalogHashParamSchema);
  if (!paramsResult.success)
    return { response: paramsResult.response } as const;
  const { id: catalogId, hash } = paramsResult.data;
  const access = await resolveCatalogRecordingRouteAccess(catalogId, hash);
  if (!access.ok) return { response: access.response } as const;
  const denied = await requireCatalogRecordingAccess(access, {
    auditResource: 'recording_playback_progress',
    deniedMessage: 'Recording not found in catalog',
    reason: 'Recording is not accessible',
    status: 404,
  });
  if (denied) return { response: denied } as const;
  // An old tab may still be flushing a previous listener's local progress.
  const owner = request.headers.get('X-Playback-Owner');
  if (owner !== null && owner !== access.userId) {
    return { response: NextResponse.json({ error: 'Playback session changed' }, { status: 401 }) };
  }
  return { access } as const;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const resolved = await resolveAccess(request, params);
    if ('response' in resolved) return resolved.response;
    const { userId, hash } = resolved.access;
    const progress = await prisma.recordingPlaybackProgress.findUnique({
      where: { userId_audioHash: { userId, audioHash: hash } },
      select: {
        positionSec: true,
        durationSec: true,
        completedAt: true,
        updatedAt: true,
      },
    });

    return NextResponse.json({
      progress: progress
        ? {
            ...progress,
            completed: progress.completedAt !== null,
            completedAt: progress.completedAt?.toISOString() ?? null,
            updatedAt: progress.updatedAt.toISOString(),
          }
        : null,
    });
  } catch (error) {
    return handlePrismaError(error, 'recording playback progress', 'fetch');
  }
}

export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    const sourceError = validateMutationSource(request);
    if (sourceError) return sourceError;
    const resolved = await resolveAccess(request, params);
    if ('response' in resolved) return resolved.response;
    const bodyResult = await validateRequestBody(
      request,
      playbackProgressBodySchema,
    );
    if (!bodyResult.success) return bodyResult.response;

    const { userId, hash } = resolved.access;
    const durationSec = bodyResult.data.durationSec;
    const positionSec = durationSec
      ? Math.min(bodyResult.data.positionSec, durationSec)
      : bodyResult.data.positionSec;
    // A position at the end is finished even when the ended event's own
    // request was lost or the position came from browser-only storage.
    const completed =
      bodyResult.data.completed || isAtPlaybackEnd(positionSec, durationSec);
    if (!completed) {
      const existing = await prisma.recordingPlaybackProgress.findUnique({
        where: { userId_audioHash: { userId, audioHash: hash } },
        select: { positionSec: true, durationSec: true, completedAt: true },
      });
      if (existing && isUnchangedProgress(existing, positionSec, durationSec)) {
        return NextResponse.json({
          progress: { ...existing, completed: existing.completedAt !== null },
        });
      }
    }
    const now = new Date();
    const progress = await prisma.recordingPlaybackProgress.upsert({
      where: { userId_audioHash: { userId, audioHash: hash } },
      create: {
        userId,
        audioHash: hash,
        positionSec,
        durationSec,
        completedAt: completed ? now : null,
      },
      update: {
        positionSec,
        durationSec: durationSec ?? undefined,
        completedAt: completed ? now : undefined,
      },
      select: { positionSec: true, durationSec: true, completedAt: true },
    });

    return NextResponse.json({
      progress: { ...progress, completed: progress.completedAt !== null },
    });
  } catch (error) {
    return handlePrismaError(error, 'recording playback progress', 'update');
  }
}
