import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/db";
import { requireCatalogEventsAccess } from "@/lib/catalog-events/access";
import { handlePrismaError, badRequest, conflict, notFound, validateParams } from "@/lib/api";
import { validateRequestBody } from "@/lib/api/validation";
import { getEventArtworkWorkflowStatuses, type ArtworkWorkflowStatus } from "@/lib/event-artwork-service";
import { readEventSources } from "@/lib/event-sources";
import { canViewEventArtworkCandidates } from "@/lib/policy/event-artwork";
import { CreateCatalogEventSchema } from "@/lib/catalog-events/validation";
import { TimestampIdParamSchema } from "@/lib/validation/schemas";
import {
  deriveEventTitle,
  normalizeOptionalString,
  parseEventSortKey,
  parseDurationHmsToSeconds,
  parsePagination,
  parsePositiveInt,
  parseSortDirection,
} from "@/lib/catalog-events/utils";
import { selectEventPlaybackProgress, summarizePlaybackProgress } from "@/lib/playback-progress";
import {
  buildReadableCatalogEventWhere,
  catalogEventVisibilityWhere,
  loadSessionOrdinals,
  listReadableCatalogEvents,
  resolveReadableEventIds,
} from "@/lib/catalog-events/read-service";
import { resolveCatalogRecordingTitle } from "@/lib/catalog-recordings/read-service";
import { loadEventCreationContext } from "@/lib/catalog-events/create-candidates";
import {
  buildEventCreationConflictDetails,
  CREATE_DISTINCT_EVENT_INTENT,
  type EventCreationConflictDetails,
} from "@/lib/catalog-events/create-conflict";

export const dynamic = "force-dynamic";

async function loadEventAssetSummary(workflowGroupId: string, eventId: number): Promise<{ sourceCount: number }> {
  try {
    const sources = await readEventSources(workflowGroupId, eventId);
    return {
      sourceCount: sources.length,
    };
  } catch (error) {
    console.warn(`Failed to load event asset summary for ${workflowGroupId}/${eventId}:`, error);
    return {
      sourceCount: 0,
    };
  }
}

function parseReleasedParam(value: string | null): boolean | null {
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function parseListOrderBy(
  sortKey: "title" | "date" | "sortOrder" | "recordingCount" | "location" | "released",
  sortDir: "asc" | "desc"
): Prisma.CatalogEventOrderByWithRelationInput[] {
  if (sortKey === "title") {
    return [{ title: sortDir }, { id: "asc" }];
  }
  if (sortKey === "sortOrder") {
    return [{ sortOrder: sortDir }, { id: "asc" }];
  }
  if (sortKey === "recordingCount") {
    return [{ recordings: { _count: sortDir } }, { id: "asc" }];
  }
  if (sortKey === "location") {
    return [{ location: { name: sortDir } }, { id: "asc" }];
  }
  if (sortKey === "released") {
    return [{ released: sortDir }, { dateYear: "desc" }, { dateMonth: "desc" }, { dateDay: "desc" }, { id: "asc" }];
  }

  return [
    { dateYear: sortDir },
    { dateMonth: sortDir },
    { dateDay: sortDir },
    { sessionIndex: sortDir },
    { id: "asc" },
  ];
}

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/catalogs/:id/events
 * Event listing for users with events view access.
 */
export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const paramsResult = validateParams(await params, TimestampIdParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const workflowGroupId = paramsResult.data.id;
    const { searchParams } = new URL(request.url);

    const group = await prisma.workflowGroup.findFirst({
      where: { id: workflowGroupId, isActive: true },
      select: { id: true },
    });
    if (!group) {
      return notFound("catalog");
    }
    const { catalogGrant, userId, policyContext } = await requireCatalogEventsAccess(workflowGroupId, "view");
    const readableEventIds = await resolveReadableEventIds(
      workflowGroupId,
      catalogGrant
    );
    const visibilityWhere = catalogEventVisibilityWhere(readableEventIds);

    const released = parseReleasedParam(searchParams.get("released"));
    const locationId = parsePositiveInt(searchParams.get("location"));
    const dateYear = parsePositiveInt(searchParams.get("dateYear"));
    const search = normalizeOptionalString(searchParams.get("search"));
    const sequenceOnly = searchParams.get("sequence") === "true";
    const sequenceEventId = parsePositiveInt(searchParams.get("current"));
    const sortKey = parseEventSortKey(searchParams.get("sort"));
    const sortDir = parseSortDirection(searchParams.get("dir"));
    const pagination = parsePagination(searchParams);

    const eventFilters: Prisma.CatalogEventWhereInput = {
      ...(released !== null ? { released } : {}),
      ...(locationId !== null ? { locationId } : {}),
      ...(dateYear !== null ? { dateYear } : {}),
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: "insensitive" } },
              { location: { name: { contains: search, mode: "insensitive" } } },
            ],
          }
        : {}),
    };
    const where = buildReadableCatalogEventWhere(workflowGroupId, readableEventIds, eventFilters);

    if (sequenceOnly) {
      if (sequenceEventId === null) {
        return badRequest("Missing or invalid current event id");
      }

      // Keep the response bounded: only IDs are needed to locate the current
      // event, then details are loaded for its two neighbors at most.
      const orderedIds = await prisma.catalogEvent.findMany({
        where,
        orderBy: parseListOrderBy(sortKey, sortDir),
        select: { id: true },
      });
      const index = orderedIds.findIndex((event) => event.id === sequenceEventId);
      if (index < 0) {
        return NextResponse.json({
          previous: null,
          next: null,
          position: null,
          total: orderedIds.length,
        });
      }

      const previousId = index > 0 ? orderedIds[index - 1].id : null;
      const nextId = index < orderedIds.length - 1 ? orderedIds[index + 1].id : null;
      const neighborIds = [previousId, nextId].filter((id): id is number => id !== null);
      const neighbors =
        neighborIds.length > 0
          ? await prisma.catalogEvent.findMany({
              where: { AND: [where, { id: { in: neighborIds } }] },
              select: {
                id: true,
                dateYear: true,
                dateMonth: true,
                dateDay: true,
                location: { select: { id: true, name: true } },
              },
            })
          : [];
      const neighborById = new Map(neighbors.map((event) => [event.id, event]));

      return NextResponse.json({
        previous: previousId === null ? null : (neighborById.get(previousId) ?? null),
        next: nextId === null ? null : (neighborById.get(nextId) ?? null),
        position: index + 1,
        total: orderedIds.length,
      });
    }

    const isFiltered = released !== null || locationId !== null || dateYear !== null || Boolean(search);

    const [total, totalAllMaybe, events, yearRows, locationRows] = await Promise.all([
      prisma.catalogEvent.count({ where }),
      isFiltered
        ? prisma.catalogEvent.count({
            where: { workflowGroupId, ...visibilityWhere },
          })
        : Promise.resolve<number | null>(null),
      listReadableCatalogEvents(workflowGroupId, readableEventIds, eventFilters, {
        orderBy: parseListOrderBy(sortKey, sortDir),
        skip: pagination.skip,
        take: pagination.take,
      }),
      prisma.catalogEvent.findMany({
        where: { workflowGroupId, ...visibilityWhere },
        distinct: ["dateYear"],
        select: { dateYear: true },
        orderBy: { dateYear: "desc" },
      }),
      prisma.location.findMany({
        where: {
          catalogEvents: {
            some: { workflowGroupId, ...visibilityWhere },
          },
        },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
    ]);

    const totalAll = totalAllMaybe ?? total;

    const primaryHashes = Array.from(
      new Set(
        events
          .map((event) => event.recordings.find((recording) => recording.isPrimary)?.audioHash)
          .filter((hash): hash is string => typeof hash === "string")
      )
    );
    const eventHashes = Array.from(
      new Set(events.flatMap((event) => event.recordings.map((recording) => recording.audioHash)))
    );

    const [catalogRows, metadataRows, playbackRows] = await Promise.all([
      eventHashes.length > 0
        ? prisma.catalogEntry.findMany({
            where: { workflowGroupId, audioHash: { in: eventHashes } },
            select: { audioHash: true, sourceTitle: true, durationHms: true },
          })
        : Promise.resolve([]),
      primaryHashes.length > 0
        ? prisma.audioMetadata.findMany({
            where: { workflowGroupId, audioHash: { in: primaryHashes } },
            select: { audioHash: true, title: true },
          })
        : Promise.resolve([]),
      eventHashes.length > 0
        ? prisma.recordingPlaybackProgress.findMany({
            where: { userId, audioHash: { in: eventHashes } },
            select: {
              audioHash: true,
              positionSec: true,
              durationSec: true,
              completedAt: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const sessionOrdinals = await loadSessionOrdinals(
      workflowGroupId,
      readableEventIds,
      events
    );

    const sourceTitleByHash = new Map(catalogRows.map((row) => [row.audioHash, row.sourceTitle]));
    const durationByHash = new Map(
      catalogRows.map((row) => [row.audioHash, parseDurationHmsToSeconds(row.durationHms)])
    );
    const curatedTitleByHash = new Map(metadataRows.map((row) => [row.audioHash, row.title]));
    const playbackByHash = new Map(playbackRows.map((row) => [row.audioHash, row]));
    const eventAssetPairs = await Promise.all(
      events.map(async (event) => [event.id, await loadEventAssetSummary(workflowGroupId, event.id)] as const)
    );
    const eventAssetsById = new Map(eventAssetPairs);
    const artworkStatuses = await getEventArtworkWorkflowStatuses(
      workflowGroupId,
      events.map((event) => event.id)
    );
    const canSeeDraftArtworkState = canViewEventArtworkCandidates(policyContext);

    const serialized = events.map((event) => {
      const sessionOrdinal = sessionOrdinals.get(event.id) ?? {
        ordinal: 1,
        count: 1,
      };
      const primaryHash = event.recordings.find((recording) => recording.isPrimary)?.audioHash;
      // Without a primary the event plays and downloads its first recording, so
      // the hash still names that one for the download marker. The title stays
      // empty, so the list says that the primary is missing.
      const primaryAudioHash = primaryHash ?? event.recordings[0]?.audioHash ?? null;
      const primaryTitle =
        primaryHash === undefined
          ? null
          : resolveCatalogRecordingTitle(primaryHash, {
              curatedTitle: curatedTitleByHash.get(primaryHash),
              sourceTitle: sourceTitleByHash.get(primaryHash),
            });
      const eventAssets = eventAssetsById.get(event.id) ?? {
        sourceCount: 0,
      };
      const rawArtworkStatus = artworkStatuses.get(event.id) ?? "none";
      const artworkStatus: ArtworkWorkflowStatus = canSeeDraftArtworkState
        ? rawArtworkStatus
        : rawArtworkStatus === "published" || rawArtworkStatus === "published-with-newer-drafts"
          ? "published"
          : "none";
      const playback = selectEventPlaybackProgress(
        event.recordings.map((recording) =>
          summarizePlaybackProgress(playbackByHash.get(recording.audioHash), durationByHash.get(recording.audioHash))
        )
      );

      return {
        id: event.id,
        workflowGroupId: event.workflowGroupId,
        title: event.title,
        locationId: event.locationId,
        location: event.location,
        dateYear: event.dateYear,
        dateMonth: event.dateMonth,
        dateDay: event.dateDay,
        sessionIndex: event.sessionIndex,
        sessionOrdinal: sessionOrdinal.ordinal,
        sessionCount: sessionOrdinal.count,
        description: event.description,
        released: event.released,
        sortOrder: event.sortOrder,
        createdAt: event.createdAt,
        updatedAt: event.updatedAt,
        recordingCount: event.recordings.length,
        sourceCount: eventAssets.sourceCount,
        artworkStatus,
        primaryAudioHash,
        primaryTitle,
        playback,
      };
    });

    const totalPages = pagination.limit === 0 ? 1 : Math.max(1, Math.ceil(total / pagination.limit));

    return NextResponse.json({
      events: serialized,
      filterOptions: {
        years: yearRows.map((row) => row.dateYear),
        locations: locationRows,
      },
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalAll,
        totalPages,
      },
    });
  } catch (error) {
    return handlePrismaError(error, "catalog event", "fetch");
  }
}

/**
 * POST /api/catalogs/:id/events
 * Event creation for admins.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const paramsResult = validateParams(await params, TimestampIdParamSchema);
    if (!paramsResult.success) return paramsResult.response;
    const workflowGroupId = paramsResult.data.id;
    const bodyResult = await validateRequestBody(request, CreateCatalogEventSchema);
    if (!bodyResult.success) return bodyResult.response;
    const body = bodyResult.data;
    const { userId } = await requireCatalogEventsAccess(workflowGroupId, "edit");

    const [group, location] = await Promise.all([
      prisma.workflowGroup.findFirst({
        where: { id: workflowGroupId, isActive: true },
        select: { id: true },
      }),
      prisma.location.findFirst({
        where: {
          id: body.locationId,
          workflowGroupId: workflowGroupId,
        },
        select: { id: true, name: true },
      }),
    ]);

    if (!group) {
      return notFound("catalog");
    }
    if (!location) {
      return notFound("location");
    }
    try {
      const result = await prisma.$transaction<
        | { kind: "conflict"; details: EventCreationConflictDetails }
        | { kind: "created"; event: Awaited<ReturnType<typeof createEvent>> }
      >(async (tx) => {
        const creationContext = await loadEventCreationContext(tx, {
          workflowGroupId: workflowGroupId,
          locationId: body.locationId,
          dateYear: body.dateYear,
          dateMonth: body.dateMonth ?? null,
          dateDay: body.dateDay ?? null,
        });

        if (
          creationContext.candidates.length > 0 &&
          body.intent !== CREATE_DISTINCT_EVENT_INTENT
        ) {
          return {
            kind: "conflict",
            details: buildEventCreationConflictDetails(
              creationContext.candidates
            ),
          };
        }

        const sessionIndex = creationContext.nextSessionIndex;
        const title =
          body.title ??
          deriveEventTitle(
            location.name,
            body.dateYear,
            body.dateMonth ?? null,
            body.dateDay ?? null,
            sessionIndex
          );

        const event = await createEvent(tx, {
          ...body,
          workflowGroupId,
          sessionIndex,
          title,
          userId,
        });
        return { kind: "created", event };
      });

      if (result.kind === "conflict") {
        return conflict(
          "One or more events already cover this location and date. " +
            "Choose an existing event or confirm that this is a distinct event.",
          result.details
        );
      }

      const created = result.event;
      return NextResponse.json(
        {
          ...created,
          recordingCount: created._count.recordings,
        },
        { status: 201 }
      );
    } catch (error) {
      // COALESCE identity index conflict
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: string }).code === "P2002"
      ) {
        return conflict("Event with this location, date, and session already exists");
      }
      throw error;
    }
  } catch (error) {
    return handlePrismaError(error, "catalog event", "create");
  }
}

async function createEvent(
  tx: Prisma.TransactionClient,
  input: {
    workflowGroupId: string;
    locationId: number;
    dateYear: number;
    dateMonth?: number | null;
    dateDay?: number | null;
    description?: string | null;
    sortOrder?: number;
    sessionIndex: number;
    title: string;
    userId: string;
  }
) {
  return tx.catalogEvent.create({
    data: {
      workflowGroupId: input.workflowGroupId,
      title: input.title,
      locationId: input.locationId,
      dateYear: input.dateYear,
      dateMonth: input.dateMonth ?? null,
      dateDay: input.dateDay ?? null,
      sessionIndex: input.sessionIndex,
      description: input.description ?? null,
      sortOrder: input.sortOrder ?? 0,
      createdById: input.userId,
      updatedById: input.userId,
    },
    include: {
      location: { select: { id: true, name: true } },
      _count: { select: { recordings: true } },
    },
  });
}
