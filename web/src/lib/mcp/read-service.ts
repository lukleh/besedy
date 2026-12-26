import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/db';
import { grantForRole } from '@/lib/policy/catalog-permissions';
import {
  catalogEventVisibilityWhere,
  catalogEventRecordingVisibilityWhere,
  listReadableCatalogEvents,
  loadReadableCatalogEvent,
  resolveReadableEventIds,
} from '@/lib/catalog-events/read-service';
import {
  loadCatalogRecordingReadModels,
  type CatalogRecordingReadModel,
} from '@/lib/catalog-recordings/read-service';
import { resolveTranscriptsPath } from '@/lib/paths';
import {
  getAvailableTranscripts,
  loadTranscript,
  type TranscriptBackend,
} from '@/lib/transcript';
import {
  resolveSearchTranscriptSource,
  resolveSearchTranscriptSources,
} from '@/lib/correction/resolve';
import { loadPublishedTranscript } from '@/lib/correction/reader-transcript';
import { getRagBackendKey } from '@/lib/runtime-config';
import {
  executeCatalogLexicalSearch,
  executeCatalogSearch,
  type CatalogSearchResult,
} from '@/lib/search/search-service';
import {
  RagServiceError,
  buildAllowedAudioHashesQuery,
  buildEligibleAudioHashesQuery,
  type LexicalMatchMode,
  type SearchMetadataFilters,
} from '@/lib/search/search-helpers';
import { getMcpResourceUrl } from '@/lib/mcp/config';

export type McpEventOrder = 'asc' | 'desc';

// Deliberate: MCP shows every role only the events and recordings a listener may
// see, so no role or permission widens it (docs/web/mcp-server.md).
const MCP_VISIBILITY_GRANT = grantForRole('listener');
const MAX_FULL_TRANSCRIPT_TEXT_CHARS = 200_000;
const MAX_FULL_TRANSCRIPT_SEGMENTS = 2_000;
const MAX_FULL_TRANSCRIPT_SEGMENT_JSON_CHARS = 400_000;
const TRANSCRIPT_AVAILABILITY_LOOKUP_CONCURRENCY = 8;
// Seconds of transcript on each side of a bookmark in its transcriptRequest.
const BOOKMARK_TRANSCRIPT_CONTEXT_SEC = 60;

export interface McpEventListInput {
  cursor?: string;
  limit: number;
  order: McpEventOrder;
  query?: string;
  date?: {
    year: number;
    month?: number;
    day?: number;
  };
  locationId?: number;
}

export interface McpLookupListInput {
  cursor?: string;
  limit: number;
  query?: string;
}

interface McpTranscriptCommonInput {
  startSec?: number;
  endSec?: number;
}

export type McpTranscriptInput = McpTranscriptCommonInput &
  (
    | { mode: 'full' }
    | {
        mode: 'page';
        segmentOffset: number;
        segmentLimit: number;
        maxTextChars: number;
      }
  );

export interface McpBookmarkListInput {
  cursor?: string;
  limit: number;
  query?: string;
  audioHash?: string;
}

export interface McpEventRecordingPageInput {
  offset: number;
  limit: number;
}

export type McpReadErrorCode =
  | 'invalid_cursor'
  | 'not_found'
  | 'transcript_not_found'
  | 'invalid_window'
  | 'response_too_large'
  | 'search_not_configured'
  | 'search_unavailable';

function isRetryableReadError(code: McpReadErrorCode): boolean {
  return code === 'search_unavailable';
}

export class McpReadError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly code: McpReadErrorCode,
    message: string,
  ) {
    super(message);
    this.retryable = isRetryableReadError(code);
  }
}

function serializeDate(year: number, month: number | null, day: number | null) {
  return { year, month, day };
}

function escapePrismaContains(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

interface McpEventCursor {
  version: 1;
  catalogId: string;
  order: McpEventOrder;
  dateYear: number;
  dateMonth: number | null;
  dateDay: number | null;
  sessionIndex: number;
  eventId: number;
}

type McpLookupKind = 'location' | 'recorder';

/**
 * Lookup cursors carry the sort key (name, id) of the last returned item as a
 * boundary. The next page is every item that sorts after that boundary in the
 * current list. The stored name is never required to match the item's current
 * name: a rename between pages therefore cannot invalidate the cursor and
 * cannot skip items. A renamed item that now sorts after the boundary is
 * returned again, which is the safe direction.
 */
interface McpLookupCursor {
  version: 1;
  catalogId: string;
  kind: McpLookupKind;
  query: string | null;
  id: number;
  name: string;
}

function compareLookupItems(
  left: { id: number; name: string },
  right: { id: number; name: string },
): number {
  return (
    left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) ||
    left.id - right.id
  );
}

function isIntegerInRange(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function encodeMcpEventCursor(
  catalogId: string,
  order: McpEventOrder,
  event: {
    id: number;
    dateYear: number;
    dateMonth: number | null;
    dateDay: number | null;
    sessionIndex: number;
  },
): string {
  const cursor: McpEventCursor = {
    version: 1,
    catalogId,
    order,
    dateYear: event.dateYear,
    dateMonth: event.dateMonth,
    dateDay: event.dateDay,
    sessionIndex: event.sessionIndex,
    eventId: event.id,
  };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function encodeMcpLookupCursor(
  catalogId: string,
  kind: McpLookupKind,
  query: string | undefined,
  item: { id: number; name: string },
): string {
  const cursor: McpLookupCursor = {
    version: 1,
    catalogId,
    kind,
    query: query ?? null,
    id: item.id,
    name: item.name,
  };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeMcpLookupCursor(
  encoded: string,
  catalogId: string,
  kind: McpLookupKind,
  query: string | undefined,
): McpLookupCursor {
  try {
    const value = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as Partial<McpLookupCursor>;
    if (
      value.version !== 1 ||
      value.catalogId !== catalogId ||
      value.kind !== kind ||
      value.query !== (query ?? null) ||
      !isIntegerInRange(value.id, 1, Number.MAX_SAFE_INTEGER) ||
      typeof value.name !== 'string'
    ) {
      throw new Error('Invalid lookup cursor payload');
    }
    return value as McpLookupCursor;
  } catch {
    throw new McpReadError(
      'invalid_cursor',
      `Invalid ${kind} cursor for the selected catalog or query`,
    );
  }
}

function decodeMcpEventCursor(
  encoded: string,
  catalogId: string,
  order: McpEventOrder,
): McpEventCursor {
  try {
    const value = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as Partial<McpEventCursor>;
    const validMonth =
      value.dateMonth === null || isIntegerInRange(value.dateMonth, 1, 12);
    const validDay =
      value.dateDay === null || isIntegerInRange(value.dateDay, 1, 31);
    if (
      value.version !== 1 ||
      value.catalogId !== catalogId ||
      value.order !== order ||
      !isIntegerInRange(value.dateYear, 1900, 2100) ||
      !validMonth ||
      !validDay ||
      !isIntegerInRange(value.sessionIndex, 1, Number.MAX_SAFE_INTEGER) ||
      !isIntegerInRange(value.eventId, 1, Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error('Invalid event cursor payload');
    }
    return value as McpEventCursor;
  } catch {
    throw new McpReadError(
      'invalid_cursor',
      'Invalid event cursor for the selected catalog or order',
    );
  }
}

/**
 * Bookmark cursors carry the (createdAt, id) of the last returned bookmark.
 * The next page is every bookmark that sorts after it, newest first, so a
 * bookmark deleted between pages cannot invalidate the cursor.
 */
interface McpBookmarkCursor {
  version: 1;
  catalogId: string;
  query: string | null;
  audioHash: string | null;
  createdAt: string;
  id: string;
}

function encodeMcpBookmarkCursor(
  catalogId: string,
  input: McpBookmarkListInput,
  bookmark: { createdAt: Date; id: string },
): string {
  const cursor: McpBookmarkCursor = {
    version: 1,
    catalogId,
    query: input.query ?? null,
    audioHash: input.audioHash ?? null,
    createdAt: bookmark.createdAt.toISOString(),
    id: bookmark.id,
  };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeMcpBookmarkCursor(
  encoded: string,
  catalogId: string,
  input: McpBookmarkListInput,
): { createdAt: Date; id: string } {
  try {
    const value = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as Partial<McpBookmarkCursor>;
    const createdAt =
      typeof value.createdAt === 'string' ? new Date(value.createdAt) : null;
    if (
      value.version !== 1 ||
      value.catalogId !== catalogId ||
      value.query !== (input.query ?? null) ||
      value.audioHash !== (input.audioHash ?? null) ||
      createdAt === null ||
      Number.isNaN(createdAt.getTime()) ||
      typeof value.id !== 'string' ||
      value.id.length === 0
    ) {
      throw new Error('Invalid bookmark cursor payload');
    }
    return { createdAt, id: value.id };
  } catch {
    throw new McpReadError(
      'invalid_cursor',
      'Invalid bookmark cursor for the selected catalog and filters',
    );
  }
}

function eventDateOrderBy(
  order: McpEventOrder,
): Prisma.CatalogEventOrderByWithRelationInput[] {
  return [
    { dateYear: order },
    { dateMonth: { sort: order, nulls: 'last' } },
    { dateDay: { sort: order, nulls: 'last' } },
    { sessionIndex: order },
    { id: order },
  ];
}

function numericCursorComparison(value: number, order: McpEventOrder) {
  return order === 'asc' ? { gt: value } : { lt: value };
}

function nullableDateCursorComparison(
  field: 'dateMonth' | 'dateDay',
  value: number | null,
  order: McpEventOrder,
): Prisma.CatalogEventWhereInput | null {
  if (value === null) return null;
  return {
    OR: [{ [field]: numericCursorComparison(value, order) }, { [field]: null }],
  };
}

function eventAfterCursorWhere(
  cursor: McpEventCursor,
): Prisma.CatalogEventWhereInput {
  const monthComparison = nullableDateCursorComparison(
    'dateMonth',
    cursor.dateMonth,
    cursor.order,
  );
  const dayComparison = nullableDateCursorComparison(
    'dateDay',
    cursor.dateDay,
    cursor.order,
  );
  const alternatives: Prisma.CatalogEventWhereInput[] = [
    { dateYear: numericCursorComparison(cursor.dateYear, cursor.order) },
  ];
  if (monthComparison) {
    alternatives.push({
      AND: [{ dateYear: cursor.dateYear }, monthComparison],
    });
  }
  if (dayComparison) {
    alternatives.push({
      AND: [
        { dateYear: cursor.dateYear },
        { dateMonth: cursor.dateMonth },
        dayComparison,
      ],
    });
  }
  alternatives.push(
    {
      AND: [
        { dateYear: cursor.dateYear },
        { dateMonth: cursor.dateMonth },
        { dateDay: cursor.dateDay },
        {
          sessionIndex: numericCursorComparison(
            cursor.sessionIndex,
            cursor.order,
          ),
        },
      ],
    },
    {
      AND: [
        { dateYear: cursor.dateYear },
        { dateMonth: cursor.dateMonth },
        { dateDay: cursor.dateDay },
        { sessionIndex: cursor.sessionIndex },
        { id: numericCursorComparison(cursor.eventId, cursor.order) },
      ],
    },
  );
  return { OR: alternatives };
}

/**
 * Transcript directory that counts as the canonical machine transcript.
 *
 * The transcription pipeline names its output component with the language
 * suffix carried by `RAG_BACKEND_KEY` (for example `…@lang-cs`). No other
 * backend is consulted.
 */
function getCanonicalTranscriptBackend(): TranscriptBackend {
  return getRagBackendKey();
}

/**
 * Which recordings get_transcript can read, by the rule it reads them with: a
 * search publication when there is one, otherwise the canonical machine
 * transcript. A publication counts without opening its artifact; its pointer
 * only moves once the artifact is written, and get_transcript reports the rare
 * missing one on its own.
 */
async function resolveMcpTranscriptAvailability(
  catalogId: string,
  audioHashes: string[],
): Promise<Map<string, boolean>> {
  const sources = await resolveSearchTranscriptSources(catalogId, audioHashes);
  const canonicalBackend = getCanonicalTranscriptBackend();
  const transcriptsPath = resolveTranscriptsPath(catalogId);
  return new Map(
    await mapWithConcurrency(
      audioHashes,
      TRANSCRIPT_AVAILABILITY_LOOKUP_CONCURRENCY,
      async (audioHash) => {
        if (sources.get(audioHash)?.kind === 'publication') {
          return [audioHash, true] as const;
        }
        const available = await getAvailableTranscripts(
          transcriptsPath,
          audioHash,
        );
        return [
          audioHash,
          available.backends.includes(canonicalBackend),
        ] as const;
      },
    ),
  );
}

function serializeRecording(recording: CatalogRecordingReadModel) {
  return {
    audioHash: recording.audioHash,
    title: recording.title,
    album: recording.album,
    durationHms: recording.durationHms,
    date: recording.date,
    location: recording.location,
    recorder: recording.recorder,
  };
}

function buildEventWebUrl(catalogId: string, eventId: number): string {
  return new URL(
    `/catalog/${encodeURIComponent(catalogId)}/event/${eventId}`,
    getMcpResourceUrl(),
  ).toString();
}

function buildRecordingWebUrl(catalogId: string, audioHash: string): string {
  return new URL(
    `/catalog/${encodeURIComponent(catalogId)}/recording/${encodeURIComponent(audioHash)}`,
    getMcpResourceUrl(),
  ).toString();
}

function buildRecordingSeekWebUrl(
  catalogId: string,
  audioHash: string,
  startSec: number,
  endSec?: number,
): string {
  const url = new URL(buildRecordingWebUrl(catalogId, audioHash));
  url.searchParams.set('seek', String(startSec));
  if (endSec !== undefined && endSec > startSec) {
    url.searchParams.set('end', String(endSec));
  }
  return url.toString();
}

function incrementCount(counts: Map<number, number>, id: number | null): void {
  if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1);
}

function paginateLookupItems<T extends { id: number; name: string }>(
  catalogId: string,
  kind: McpLookupKind,
  input: McpLookupListInput,
  items: T[],
) {
  const normalizedQuery = input.query?.toLocaleLowerCase();
  const filtered = items
    .filter(
      (item) =>
        normalizedQuery === undefined ||
        item.name.toLocaleLowerCase().includes(normalizedQuery),
    )
    .sort(compareLookupItems);
  const cursor = input.cursor
    ? decodeMcpLookupCursor(input.cursor, catalogId, kind, input.query)
    : null;
  // Resume after the cursor's sort boundary rather than after the cursor
  // item's current position, so a rename between pages cannot skip items.
  const firstAfterBoundary = cursor
    ? filtered.findIndex((item) => compareLookupItems(item, cursor) > 0)
    : 0;
  const startIndex =
    firstAfterBoundary === -1 ? filtered.length : firstAfterBoundary;
  const page = filtered.slice(startIndex, startIndex + input.limit);
  const hasMore = startIndex + page.length < filtered.length;
  return {
    items: page,
    nextCursor:
      hasMore && page.length > 0
        ? encodeMcpLookupCursor(catalogId, kind, input.query, page.at(-1)!)
        : null,
  };
}

export async function listMcpLocations(
  catalogId: string,
  input: McpLookupListInput,
) {
  const visibleEventIds = await resolveReadableEventIds(
    catalogId,
    MCP_VISIBILITY_GRANT,
  );
  const eventRows = await prisma.catalogEvent.findMany({
    where: {
      workflowGroupId: catalogId,
      ...catalogEventVisibilityWhere(visibleEventIds),
    },
    select: { locationId: true },
  });
  const eventCounts = new Map<number, number>();
  for (const row of eventRows) incrementCount(eventCounts, row.locationId);
  const ids = [...eventCounts.keys()];
  const locations =
    ids.length === 0
      ? []
      : await prisma.location.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true },
        });
  const page = paginateLookupItems(
    catalogId,
    'location',
    input,
    locations.map((location) => ({
      ...location,
      eventCount: eventCounts.get(location.id) ?? 0,
    })),
  );
  return {
    catalogId,
    locations: page.items,
    nextCursor: page.nextCursor,
  };
}

export async function listMcpRecorders(
  catalogId: string,
  input: McpLookupListInput,
) {
  const eligibleHashesQuery = buildEligibleAudioHashesQuery(
    catalogId,
    MCP_VISIBILITY_GRANT,
    null,
  );
  const recorders = await prisma.$queryRaw<
    { id: number; name: string; recordingCount: number }[]
  >(Prisma.sql`
    SELECT
      recorder.id,
      recorder.name,
      COUNT(*)::integer AS "recordingCount"
    FROM (${eligibleHashesQuery}) AS eligible
    JOIN audio_metadata metadata
      ON metadata.workflow_group_id = ${catalogId}
     AND metadata.audio_hash = eligible."audioHash"
    JOIN recorders recorder ON recorder.id = metadata.recorder_id
    GROUP BY recorder.id, recorder.name
  `);
  const page = paginateLookupItems(catalogId, 'recorder', input, recorders);
  return {
    catalogId,
    recorders: page.items,
    nextCursor: page.nextCursor,
  };
}

export async function listMcpEvents(
  catalogId: string,
  input: McpEventListInput,
) {
  const cursor = input.cursor
    ? decodeMcpEventCursor(input.cursor, catalogId, input.order)
    : null;
  const literalQuery = input.query
    ? escapePrismaContains(input.query)
    : undefined;
  const visibleEventIds = await resolveReadableEventIds(
    catalogId,
    MCP_VISIBILITY_GRANT,
  );
  const filters: Prisma.CatalogEventWhereInput = {
    ...(cursor ? { AND: [eventAfterCursorWhere(cursor)] } : {}),
    ...(input.date
      ? {
          dateYear: input.date.year,
          ...(input.date.month === undefined
            ? {}
            : { dateMonth: input.date.month }),
          ...(input.date.day === undefined ? {} : { dateDay: input.date.day }),
        }
      : {}),
    ...(input.locationId === undefined ? {} : { locationId: input.locationId }),
    ...(literalQuery
      ? {
          OR: [
            { title: { contains: literalQuery, mode: 'insensitive' } },
            { description: { contains: literalQuery, mode: 'insensitive' } },
            {
              location: {
                name: { contains: literalQuery, mode: 'insensitive' },
              },
            },
          ],
        }
      : {}),
  };
  const events = await listReadableCatalogEvents(
    catalogId,
    visibleEventIds,
    filters,
    {
      orderBy: eventDateOrderBy(input.order),
      take: input.limit + 1,
    },
  );
  const hasMore = events.length > input.limit;
  const page = hasMore ? events.slice(0, input.limit) : events;
  return {
    catalogId,
    events: page.map((event) => ({
      id: event.id,
      webUrl: buildEventWebUrl(catalogId, event.id),
      date: serializeDate(event.dateYear, event.dateMonth, event.dateDay),
      location: event.location,
    })),
    nextCursor:
      hasMore && page.length > 0
        ? encodeMcpEventCursor(catalogId, input.order, page.at(-1)!)
        : null,
  };
}

export async function getMcpEvent(
  catalogId: string,
  eventId: number,
  input: McpEventRecordingPageInput,
) {
  const readable = await loadReadableCatalogEvent(
    catalogId,
    eventId,
    MCP_VISIBILITY_GRANT,
  );
  if (!readable) throw new McpReadError('not_found', 'Event not found');
  const { event, recordings: visibleRecordings } = readable;
  const recordingPage = visibleRecordings.slice(
    input.offset,
    input.offset + input.limit,
  );
  const nextOffset =
    input.offset + recordingPage.length < visibleRecordings.length
      ? input.offset + recordingPage.length
      : null;

  return {
    catalogId,
    event: {
      id: event.id,
      webUrl: buildEventWebUrl(catalogId, event.id),
      title: event.title,
      date: serializeDate(event.dateYear, event.dateMonth, event.dateDay),
      location: event.location,
      recordings: {
        items: recordingPage.map((recording) => ({
          audioHash: recording.audioHash,
          webUrl: buildRecordingWebUrl(catalogId, recording.audioHash),
          isPrimary: recording.isPrimary,
        })),
        totalVisible: visibleRecordings.length,
        nextOffset,
      },
    },
  };
}

export async function getMcpRecording(catalogId: string, audioHash: string) {
  const visibleHashes = await resolveMcpReadableRecordingHashes(catalogId, [
    audioHash,
  ]);
  if (!visibleHashes.has(audioHash)) {
    throw new McpReadError('not_found', 'Recording not found');
  }
  const recordingByHash = await loadCatalogRecordingReadModels(catalogId, [
    audioHash,
  ]);
  const recordingModel = recordingByHash.get(audioHash)!;
  if (!recordingModel.catalogEntryExists) {
    throw new McpReadError('not_found', 'Recording not found');
  }
  const recording = serializeRecording(recordingModel);

  const visibleEventIds = await resolveReadableEventIds(
    catalogId,
    MCP_VISIBILITY_GRANT,
  );
  const eventWhere: Prisma.CatalogEventRecordingWhereInput = {
    workflowGroupId: catalogId,
    audioHash,
    ...catalogEventRecordingVisibilityWhere(visibleEventIds),
  };
  const eventLink = await prisma.catalogEventRecording.findFirst({
    where: eventWhere,
    select: {
      isPrimary: true,
      event: {
        select: {
          id: true,
          dateYear: true,
          dateMonth: true,
          dateDay: true,
          location: { select: { id: true, name: true } },
        },
      },
    },
  });

  return {
    catalogId,
    recording: {
      ...recording,
      webUrl: buildRecordingWebUrl(catalogId, audioHash),
    },
    event: eventLink
      ? {
          id: eventLink.event.id,
          webUrl: buildEventWebUrl(catalogId, eventLink.event.id),
          date: serializeDate(
            eventLink.event.dateYear,
            eventLink.event.dateMonth,
            eventLink.event.dateDay,
          ),
          location: eventLink.event.location,
          isPrimary: eventLink.isPrimary,
        }
      : null,
  };
}

function roundSeconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * The caller's own bookmarks in one catalog, newest first. Bookmarks are
 * stored without an access check, so each one is shown only while its
 * recording passes the same listener visibility as get_recording; a bookmark
 * made on a recording that is not, or no longer, released stays hidden.
 */
export async function listMcpBookmarks(
  userId: string,
  catalogId: string,
  input: McpBookmarkListInput,
) {
  const cursor = input.cursor
    ? decodeMcpBookmarkCursor(input.cursor, catalogId, input)
    : null;
  const literalQuery = input.query
    ? escapePrismaContains(input.query)
    : undefined;
  const rows = await prisma.recordingBookmark.findMany({
    where: {
      userId,
      workflowGroupId: catalogId,
      ...(input.audioHash ? { audioHash: input.audioHash } : {}),
      AND: [
        ...(cursor
          ? [
              {
                OR: [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                ],
              },
            ]
          : []),
        ...(literalQuery
          ? [
              {
                OR: [
                  {
                    comment: { contains: literalQuery, mode: 'insensitive' },
                  },
                  {
                    excerpt: { contains: literalQuery, mode: 'insensitive' },
                  },
                ],
              } satisfies Prisma.RecordingBookmarkWhereInput,
            ]
          : []),
      ],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      audioHash: true,
      positionSec: true,
      comment: true,
      excerpt: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  const visibleHashes = await resolveMcpReadableRecordingHashes(catalogId, [
    ...new Set(rows.map((row) => row.audioHash)),
  ]);
  const visibleRows = rows.filter((row) => visibleHashes.has(row.audioHash));
  const hasMore = visibleRows.length > input.limit;
  const page = visibleRows.slice(0, input.limit);
  if (page.length === 0) return { catalogId, bookmarks: [], nextCursor: null };
  const pageHashes = [...new Set(page.map((row) => row.audioHash))];

  const visibleEventIds = await resolveReadableEventIds(
    catalogId,
    MCP_VISIBILITY_GRANT,
  );
  const [recordingByHash, eventLinks, hasTranscript] = await Promise.all([
    loadCatalogRecordingReadModels(catalogId, pageHashes),
    prisma.catalogEventRecording.findMany({
      where: {
        workflowGroupId: catalogId,
        audioHash: { in: pageHashes },
        ...catalogEventRecordingVisibilityWhere(visibleEventIds),
      },
      orderBy: [{ isPrimary: 'desc' }, { eventId: 'asc' }],
      select: {
        audioHash: true,
        isPrimary: true,
        event: {
          select: {
            id: true,
            dateYear: true,
            dateMonth: true,
            dateDay: true,
            location: { select: { id: true, name: true } },
          },
        },
      },
    }),
    resolveMcpTranscriptAvailability(catalogId, pageHashes),
  ]);
  const eventLinkByHash = new Map<string, (typeof eventLinks)[number]>();
  for (const link of eventLinks) {
    if (!eventLinkByHash.has(link.audioHash)) {
      eventLinkByHash.set(link.audioHash, link);
    }
  }

  return {
    catalogId,
    bookmarks: page.map((row) => {
      const eventLink = eventLinkByHash.get(row.audioHash);
      return {
        id: row.id,
        positionSec: row.positionSec,
        comment: row.comment,
        excerpt: row.excerpt,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        webUrl: buildRecordingSeekWebUrl(
          catalogId,
          row.audioHash,
          row.positionSec,
        ),
        recording: {
          audioHash: row.audioHash,
          title: recordingByHash.get(row.audioHash)?.title ?? row.audioHash,
          webUrl: buildRecordingWebUrl(catalogId, row.audioHash),
        },
        event: eventLink
          ? {
              id: eventLink.event.id,
              webUrl: buildEventWebUrl(catalogId, eventLink.event.id),
              date: serializeDate(
                eventLink.event.dateYear,
                eventLink.event.dateMonth,
                eventLink.event.dateDay,
              ),
              location: eventLink.event.location,
              isPrimary: eventLink.isPrimary,
            }
          : null,
        transcriptRequest:
          hasTranscript.get(row.audioHash) === true
            ? {
                audioHash: row.audioHash,
                mode: 'page' as const,
                startSec: roundSeconds(
                  Math.max(
                    0,
                    row.positionSec - BOOKMARK_TRANSCRIPT_CONTEXT_SEC,
                  ),
                ),
                endSec: roundSeconds(
                  row.positionSec + BOOKMARK_TRANSCRIPT_CONTEXT_SEC,
                ),
              }
            : null,
      };
    }),
    nextCursor:
      hasMore && page.length > 0
        ? encodeMcpBookmarkCursor(catalogId, input, page.at(-1)!)
        : null,
  };
}

export async function getMcpTranscript(
  catalogId: string,
  audioHash: string,
  input: McpTranscriptInput,
) {
  const visibleHashes = await resolveMcpReadableRecordingHashes(catalogId, [
    audioHash,
  ]);
  if (!visibleHashes.has(audioHash)) {
    throw new McpReadError('not_found', 'Recording not found');
  }
  if (
    input.startSec !== undefined &&
    input.endSec !== undefined &&
    input.endSec <= input.startSec
  ) {
    throw new McpReadError(
      'invalid_window',
      'endSec must be greater than startSec',
    );
  }

  // Agents resolve the same text search does: the corrected snapshot once one
  // has been published, and the machine transcript until then. A corrected
  // transcript is a newer version of the same transcript here, not a separate
  // kind of document, so there is no correction-specific branch below this.
  const transcriptsPath = resolveTranscriptsPath(catalogId);
  const searchSource = await resolveSearchTranscriptSource(catalogId, audioHash);
  let transcript: Awaited<ReturnType<typeof loadTranscript>> = null;

  if (searchSource.kind === 'publication') {
    transcript = await loadPublishedTranscript(catalogId, audioHash, searchSource);
    if (!transcript) {
      // Falling back to the machine text here would quietly answer from a
      // different transcript than the one search indexed.
      throw new McpReadError(
        'transcript_not_found',
        'Published transcript artifact is missing',
      );
    }
  } else {
    transcript = await loadTranscript(transcriptsPath, audioHash, getCanonicalTranscriptBackend());
  }

  if (!transcript) {
    throw new McpReadError('transcript_not_found', 'Transcript not found');
  }

  const matchingSegments = transcript.segments
    .map((segment, segmentIndex) => ({ segment, segmentIndex }))
    .filter(
      ({ segment }) =>
        (input.startSec === undefined || segment.end > input.startSec) &&
        (input.endSec === undefined || segment.start < input.endSec),
    );
  const candidates =
    input.mode === 'full'
      ? matchingSegments
      : matchingSegments.slice(
          input.segmentOffset,
          input.segmentOffset + input.segmentLimit,
        );
  const segments = [];
  let returnedTextChars = 0;
  let returnedSegmentJsonChars = 0;
  for (const { segment, segmentIndex } of candidates) {
    const textChars = segment.text.length;
    if (
      input.mode === 'page' &&
      segments.length > 0 &&
      returnedTextChars + textChars > input.maxTextChars
    ) {
      break;
    }
    const serializedSegment = {
      segmentIndex,
      text: segment.text,
      startSec: segment.start,
      endSec: segment.end,
      webUrl: buildRecordingSeekWebUrl(
        catalogId,
        audioHash,
        segment.start,
        segment.end,
      ),
    };
    const segmentJsonChars =
      input.mode === 'full' ? JSON.stringify(serializedSegment).length : 0;
    if (
      input.mode === 'full' &&
      (segments.length >= MAX_FULL_TRANSCRIPT_SEGMENTS ||
        returnedTextChars + textChars > MAX_FULL_TRANSCRIPT_TEXT_CHARS ||
        returnedSegmentJsonChars + segmentJsonChars >
          MAX_FULL_TRANSCRIPT_SEGMENT_JSON_CHARS)
    ) {
      throw new McpReadError(
        'response_too_large',
        'Transcript window is too large for full mode; use page mode or a narrower time window',
      );
    }
    segments.push(serializedSegment);
    returnedTextChars += textChars;
    returnedSegmentJsonChars += segmentJsonChars;
  }
  const nextOffset =
    input.mode === 'page' &&
    input.segmentOffset + segments.length < matchingSegments.length
      ? input.segmentOffset + segments.length
      : null;
  const continuation =
    input.mode === 'full' || nextOffset === null
      ? null
      : {
          audioHash,
          mode: 'page' as const,
          ...(input.startSec === undefined ? {} : { startSec: input.startSec }),
          ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
          segmentOffset: nextOffset,
          segmentLimit: input.segmentLimit,
          maxTextChars: input.maxTextChars,
        };

  return {
    catalogId,
    audioHash,
    recordingWebUrl: buildRecordingWebUrl(catalogId, audioHash),
    segments: {
      items: segments,
      totalMatching: matchingSegments.length,
    },
    continuation,
  };
}

async function resolveMcpReadableRecordingHashes(
  catalogId: string,
  audioHashes: string[],
): Promise<Set<string>> {
  const eligibleQuery = buildAllowedAudioHashesQuery(
    catalogId,
    audioHashes,
    MCP_VISIBILITY_GRANT,
    null,
  );
  if (!eligibleQuery) return new Set();
  const rows = await prisma.$queryRaw<{ audioHash: string }[]>(eligibleQuery);
  return new Set(rows.map((row) => row.audioHash));
}

async function assertMcpSearchFiltersVisible(
  catalogId: string,
  filters?: SearchMetadataFilters,
): Promise<void> {
  const requestedEventIds = filters?.eventIds;
  if (requestedEventIds?.length) {
    const visibleEventIds = new Set(
      (await resolveReadableEventIds(catalogId, MCP_VISIBILITY_GRANT)) ??
        [],
    );
    if (requestedEventIds.some((eventId) => !visibleEventIds.has(eventId))) {
      throw new McpReadError('not_found', 'Event not found');
    }
  }

  const requestedAudioHashes = filters?.audioHashes;
  if (!requestedAudioHashes?.length) return;
  const visibleHashes = await resolveMcpReadableRecordingHashes(
    catalogId,
    requestedAudioHashes,
  );
  if (requestedAudioHashes.some((audioHash) => !visibleHashes.has(audioHash))) {
    throw new McpReadError('not_found', 'Recording not found');
  }
}

export async function searchMcpTranscripts(
  catalogId: string,
  input: {
    query: string;
    limit: number;
    contextChunks: number;
    maxPerRecording: number;
    filters?: SearchMetadataFilters;
  },
) {
  await assertMcpSearchFiltersVisible(catalogId, input.filters);
  let execution: Awaited<ReturnType<typeof executeCatalogSearch>>;
  try {
    execution = await executeCatalogSearch({
      catalogId,
      query: input.query,
      limit: input.limit,
      includeNeighbors: input.contextChunks > 0,
      neighborCount: input.contextChunks,
      maxPerAudio: input.maxPerRecording,
      metadataFilters: input.filters ?? null,
      catalogGrant: MCP_VISIBILITY_GRANT,
      failOnMissingBundle: true,
    });
  } catch (error) {
    throwMcpSearchError(error);
  }
  const results = await serializeMcpSearchResults(
    catalogId,
    execution.results,
    input.contextChunks,
  );

  return {
    catalogId,
    query: execution.query,
    results,
  };
}

export async function findMcpTranscriptMentions(
  catalogId: string,
  input: {
    query: string;
    matchMode: LexicalMatchMode;
    limit: number;
    contextChunks: number;
    maxPerRecording: number;
    filters?: SearchMetadataFilters;
  },
) {
  await assertMcpSearchFiltersVisible(catalogId, input.filters);
  let execution: Awaited<ReturnType<typeof executeCatalogLexicalSearch>>;
  try {
    execution = await executeCatalogLexicalSearch({
      catalogId,
      query: input.query,
      matchMode: input.matchMode,
      limit: input.limit,
      includeNeighbors: input.contextChunks > 0,
      neighborCount: input.contextChunks,
      maxPerAudio: input.maxPerRecording,
      metadataFilters: input.filters ?? null,
      catalogGrant: MCP_VISIBILITY_GRANT,
      failOnMissingBundle: true,
    });
  } catch (error) {
    throwMcpSearchError(error);
  }
  const results = await serializeMcpSearchResults(
    catalogId,
    execution.results,
    input.contextChunks,
  );

  return {
    catalogId,
    query: execution.query,
    retrieval: {
      matchMode: input.matchMode,
      totalMatches: execution.totalMatches,
    },
    results,
  };
}

function throwMcpSearchError(error: unknown): never {
  if (error instanceof RagServiceError) {
    if (error.status === 404) {
      throw new McpReadError(
        'search_not_configured',
        'Transcript search is not configured for this catalog',
      );
    }
    throw new McpReadError(
      'search_unavailable',
      'Transcript search is temporarily unavailable',
    );
  }
  throw error;
}

async function serializeMcpSearchResults(
  catalogId: string,
  searchResults: CatalogSearchResult[],
  contextChunks: number,
) {
  const eventSearchResults = searchResults.filter(
    (
      result,
    ): result is CatalogSearchResult & {
      event: NonNullable<CatalogSearchResult['event']>;
    } => result.event !== null && result.event !== undefined,
  );
  if (eventSearchResults.length === 0) return [];
  const audioHashes = [
    ...new Set(eventSearchResults.map((result) => result.audioHash)),
  ];
  const hasTranscript = await resolveMcpTranscriptAvailability(
    catalogId,
    audioHashes,
  );

  return eventSearchResults.map((result) => {
    const transcriptStartSec =
      contextChunks > 0 ? result.contextStartSec : result.startSec;
    const transcriptEndSec =
      contextChunks > 0 ? result.contextEndSec : result.endSec;
    return {
      rank: result.rank,
      event: {
        ...result.event,
        webUrl: buildEventWebUrl(catalogId, result.event.id),
      },
      recording: {
        audioHash: result.audioHash,
      },
      match: {
        startSec: result.startSec,
        endSec: result.endSec,
        text: result.text,
        webUrl: buildRecordingSeekWebUrl(
          catalogId,
          result.audioHash,
          result.startSec,
          result.endSec,
        ),
      },
      context:
        contextChunks > 0
          ? {
              startSec: result.contextStartSec,
              endSec: result.contextEndSec,
              beforeText:
                result.neighbors.before
                  .map((neighbor) => neighbor.text)
                  .join('\n\n') || null,
              afterText:
                result.neighbors.after
                  .map((neighbor) => neighbor.text)
                  .join('\n\n') || null,
            }
          : null,
      transcriptRequest:
        hasTranscript.get(result.audioHash) === true &&
        transcriptEndSec > transcriptStartSec
          ? {
              audioHash: result.audioHash,
              mode: 'page' as const,
              startSec: transcriptStartSec,
              endSec: transcriptEndSec,
            }
          : null,
    };
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  operation: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await operation(items[index]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () =>
      worker(),
    ),
  );
  return results;
}
