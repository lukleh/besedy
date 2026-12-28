import type { CatalogCapability } from "@/lib/access/capabilities";
import { getEventCatalogHealth } from "@/lib/catalog-events/health";
import { loadCorrectionOverview } from "@/lib/correction/overview";
import { isReadyToPublish } from "@/lib/correction/overview-status";
import prisma from "@/lib/db";
import { findOpenFailureIds } from "@/lib/ingest/open-failures";
import { canEditCatalogEvents } from "@/lib/policy/event";
import type { SpravaOverview, Todo } from "@/lib/sprava-overview-types";

const WEEKS = 12;
/** Refused sign-ins and errors older than this no longer wait for anybody. */
const RECENT_DAYS = 7;
const MAX_REFUSED = 5;
const MAX_NAMED = 3;

interface OverviewInput {
  catalogId: string;
  userId: string;
  capability: CatalogCapability;
  isSystemAdmin: boolean;
}

/**
 * What waits for one person, and how many people listen. Each row is read only
 * for somebody who can act on it. A query that fails fails the whole answer:
 * a page that misses a row would claim that nothing waits.
 */
export async function loadSpravaOverview(input: OverviewInput): Promise<SpravaOverview> {
  const { catalogId, capability, isSystemAdmin } = input;
  const [listeners, ...rows] = await Promise.all([
    loadWeeklyListeners(catalogId),
    isSystemAdmin ? loadFailedUploads(catalogId) : [],
    isSystemAdmin ? loadFailedSync(catalogId) : [],
    capability.canPublishTranscript ? loadReadyTranscripts(input) : [],
    canEditCatalogEvents(capability) ? loadUnassignedRecordings(catalogId) : [],
    capability.canManageAccess ? loadRefusedSignIns() : [],
    isSystemAdmin ? loadAppErrors() : [],
  ]);
  return { todo: rows.flat(), listeners };
}

async function loadFailedUploads(catalogId: string): Promise<Todo[]> {
  const ids = await findOpenFailureIds(catalogId);
  const newest = await prisma.recordingIntake.findFirst({
    where: { id: { in: ids.slice(0, 1) } },
    select: {
      originalFilename: true,
      finishedAt: true,
      updatedAt: true,
      dateYear: true,
      dateMonth: true,
      dateDay: true,
      location: { select: { name: true } },
    },
  });
  if (!newest) return [];
  return [
    {
      kind: "failedUploads",
      count: ids.length,
      newest: {
        filename: newest.originalFilename,
        at: (newest.finishedAt ?? newest.updatedAt).toISOString(),
        locationName: newest.location?.name ?? null,
        dateYear: newest.dateYear,
        dateMonth: newest.dateMonth,
        dateDay: newest.dateDay,
      },
    },
  ];
}

async function loadFailedSync(catalogId: string): Promise<Todo[]> {
  const failed = await prisma.catalogSyncState.findFirst({
    where: { workflowGroupId: catalogId, status: "ERROR" },
    orderBy: { syncedAt: "desc" },
    select: { lastSuccessfulAt: true },
  });
  if (!failed) return [];
  return [{ kind: "failedSync", lastSuccessAt: failed.lastSuccessfulAt?.toISOString() ?? null }];
}

async function loadReadyTranscripts({ catalogId, userId, capability }: OverviewInput): Promise<Todo[]> {
  const { workspaces } = await loadCorrectionOverview({
    catalogId,
    actorKey: userId,
    canSeeUnreleased: capability.canSeeUnreleased,
  });
  const ready = workspaces.filter(isReadyToPublish);
  if (ready.length === 0) return [];
  const first = ready.slice(0, MAX_NAMED).map(({ recording }) => ({
    locationName: recording.locationName,
    dateYear: recording.dateYear,
    dateMonth: recording.dateMonth,
    dateDay: recording.dateDay,
  }));
  return [{ kind: "readyTranscripts", count: ready.length, first }];
}

async function loadUnassignedRecordings(catalogId: string): Promise<Todo[]> {
  const { unassignedRecordings: count } = await getEventCatalogHealth(catalogId);
  return count > 0 ? [{ kind: "unassignedRecordings", count }] : [];
}

/** People who tried to sign in and still could not: nobody has added them since. */
async function loadRefusedSignIns(): Promise<Todo[]> {
  const rows = await prisma.$queryRaw<Array<{ email: string; at: Date }>>`
    SELECT a.subject_id AS email, MAX(a.created_at) AS at
    FROM audit_log a
    WHERE a.action = 'LOGIN_FAILED'
      AND a.created_at >= ${daysAgo(RECENT_DAYS)}
      AND a.details->>'reason' = 'not_authorized'
      AND a.subject_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM users u WHERE u.email = a.subject_id)
      AND NOT EXISTS (
        SELECT 1 FROM portal_admission p WHERE p.email = a.subject_id AND p.status = 'PENDING'
      )
    GROUP BY a.subject_id
    ORDER BY 2 DESC
    LIMIT ${MAX_REFUSED}
  `;
  return rows.map(({ email, at }) => ({ kind: "refusedSignIn", email, at: at.toISOString() }));
}

/** Errors that signed-in people met. Reports without a person can come from anybody. */
async function loadAppErrors(): Promise<Todo[]> {
  const rows = await prisma.$queryRaw<Array<{ people: number; message: string; at: Date }>>`
    SELECT message, created_at AS at,
           (SELECT COUNT(DISTINCT user_id)::int FROM client_error_report
            WHERE user_id IS NOT NULL AND created_at >= ${daysAgo(RECENT_DAYS)}) AS people
    FROM client_error_report
    WHERE user_id IS NOT NULL AND created_at >= ${daysAgo(RECENT_DAYS)}
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return rows.map(({ people, message, at }) => ({
    kind: "appErrors",
    people,
    // One line for the row. The page behind it has the whole message.
    message: message.trim().split("\n")[0].slice(0, 200),
    at: at.toISOString(),
  }));
}

/**
 * Different people per week, Monday to Sunday in Prague. The audit log knows
 * every stream but no offline listening; saved positions know both, but only
 * the last time for each recording. Together they miss the least. Opening a
 * recording already streams its start, so this counts openings too.
 */
async function loadWeeklyListeners(catalogId: string): Promise<SpravaOverview["listeners"]> {
  return prisma.$queryRaw`
    WITH weeks AS (
      SELECT generate_series(
        date_trunc('week', now() AT TIME ZONE 'Europe/Prague') - make_interval(weeks => ${WEEKS - 1}::int),
        date_trunc('week', now() AT TIME ZONE 'Europe/Prague'),
        interval '1 week'
      ) AS week
    ),
    heard AS (
      SELECT user_id, created_at AS at FROM audit_log
      WHERE action = 'AUDIO_STREAMED' AND user_id IS NOT NULL AND catalog_id = ${catalogId}
        AND created_at >= ${daysAgo(WEEKS * 7 + 1)}
      UNION ALL
      SELECT user_id, updated_at FROM recording_playback_progress
      WHERE updated_at >= ${daysAgo(WEEKS * 7 + 1)}
    )
    SELECT to_char(weeks.week, 'YYYY-MM-DD') AS week, COUNT(DISTINCT heard.user_id)::int AS people
    FROM weeks
    LEFT JOIN heard
      ON date_trunc('week', heard.at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Prague') = weeks.week
    GROUP BY weeks.week
    ORDER BY weeks.week
  `;
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}
