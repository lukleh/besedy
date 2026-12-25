import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as getCatalogEventsRoute } from "@/app/api/catalogs/[id]/events/route";
import { grantForRole } from "@/lib/policy/catalog-permissions";

const getCatalogEvents = (request: NextRequest) =>
  getCatalogEventsRoute(request, { params: Promise.resolve({ id: "20260201_120000" }) });

vi.mock("@/lib/catalog-events/access", () => ({
  requireCatalogEventsAccess: vi.fn(),
}));

vi.mock("@/lib/catalog-events/visibility", () => ({
  getPublishedVisibleEventIds: vi.fn(),
}));

vi.mock("@/lib/event-artwork-service", () => ({
  getEventArtworkWorkflowStatuses: vi.fn(),
}));

vi.mock("@/lib/policy/event-artwork", () => ({
  canViewEventArtworkCandidates: vi.fn(),
}));

vi.mock("@/lib/event-sources", () => ({
  readEventSources: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: {
    workflowGroup: {
      findFirst: vi.fn(),
    },
    catalogEvent: {
      count: vi.fn(),
      findMany: vi.fn(),
    },
    location: {
      findMany: vi.fn(),
    },
    catalogEntry: {
      findMany: vi.fn(),
    },
    audioMetadata: {
      findMany: vi.fn(),
    },
    recordingPlaybackProgress: {
      findMany: vi.fn(),
    },
  },
}));

describe("catalog events route", () => {
  const catalogId = "20260201_120000";
  const primaryHash = "a".repeat(64);
  const eventRow = {
    id: 7,
    workflowGroupId: catalogId,
    title: "Visible event",
    locationId: 3,
    location: { id: 3, name: "Praha" },
    dateYear: 2024,
    dateMonth: 4,
    dateDay: 3,
    sessionIndex: 1,
    description: null,
    released: false,
    sortOrder: 1,
    createdAt: new Date("2024-04-03T10:00:00.000Z"),
    updatedAt: new Date("2024-04-03T10:00:00.000Z"),
    recordings: [{ audioHash: primaryHash, isPrimary: true }],
    _count: { recordings: 1 },
  };

  let requireCatalogEventsAccess: ReturnType<typeof vi.fn>;
  let getPublishedVisibleEventIds: ReturnType<typeof vi.fn>;
  let getEventArtworkWorkflowStatuses: ReturnType<typeof vi.fn>;
  let canViewEventArtworkCandidates: ReturnType<typeof vi.fn>;
  let readEventSources: ReturnType<typeof vi.fn>;
  let prisma: {
    workflowGroup: { findFirst: ReturnType<typeof vi.fn> };
    catalogEvent: {
      count: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
    };
    location: { findMany: ReturnType<typeof vi.fn> };
    catalogEntry: { findMany: ReturnType<typeof vi.fn> };
    audioMetadata: { findMany: ReturnType<typeof vi.fn> };
    recordingPlaybackProgress: { findMany: ReturnType<typeof vi.fn> };
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    requireCatalogEventsAccess = (await import("@/lib/catalog-events/access")).requireCatalogEventsAccess as ReturnType<
      typeof vi.fn
    >;
    getPublishedVisibleEventIds = (await import("@/lib/catalog-events/visibility"))
      .getPublishedVisibleEventIds as ReturnType<typeof vi.fn>;
    getEventArtworkWorkflowStatuses = (await import("@/lib/event-artwork-service"))
      .getEventArtworkWorkflowStatuses as ReturnType<typeof vi.fn>;
    canViewEventArtworkCandidates = (await import("@/lib/policy/event-artwork"))
      .canViewEventArtworkCandidates as ReturnType<typeof vi.fn>;
    readEventSources = (await import("@/lib/event-sources")).readEventSources as ReturnType<typeof vi.fn>;
    prisma = (await import("@/lib/db")).default as unknown as typeof prisma;

    requireCatalogEventsAccess.mockResolvedValue({
      userId: "owner-1",
      catalogGrant: grantForRole("curator"),
    });
    getPublishedVisibleEventIds.mockResolvedValue([7]);
    getEventArtworkWorkflowStatuses.mockResolvedValue(new Map([[7, "draft-only"]]));
    canViewEventArtworkCandidates.mockReturnValue(true);
    readEventSources.mockResolvedValue([]);

    prisma.workflowGroup.findFirst.mockResolvedValue({ id: catalogId });
    prisma.catalogEvent.count.mockResolvedValue(1);
    prisma.catalogEvent.findMany
      .mockResolvedValueOnce([eventRow])
      .mockResolvedValueOnce([{ dateYear: 2024 }])
      .mockResolvedValueOnce([
        {
          id: 7,
          locationId: 3,
          dateYear: 2024,
          dateMonth: 4,
          dateDay: 3,
          sessionIndex: 1,
        },
      ]);
    prisma.location.findMany.mockResolvedValue([{ id: 3, name: "Praha" }]);
    prisma.catalogEntry.findMany.mockResolvedValue([
      {
        audioHash: primaryHash,
        sourceTitle: "Primary recording",
        durationHms: "01:00:00",
      },
    ]);
    prisma.audioMetadata.findMany.mockResolvedValue([]);
    prisma.recordingPlaybackProgress.findMany.mockResolvedValue([]);
  });

  it("keeps draft events visible for curator listings", async () => {
    const response = await getCatalogEvents(new NextRequest(`http://localhost/api/catalogs/${catalogId}/events`));

    expect(response.status).toBe(200);
    expect(getPublishedVisibleEventIds).not.toHaveBeenCalled();
    expect(prisma.catalogEvent.count).toHaveBeenCalledWith({
      where: {
        workflowGroupId: catalogId,
      },
    });
    expect(prisma.catalogEvent.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          workflowGroupId: catalogId,
        },
        include: expect.objectContaining({
          recordings: {
            select: { audioHash: true, isPrimary: true, sortOrder: true },
            orderBy: [{ sortOrder: "asc" }, { audioHash: "asc" }],
          },
        }),
      })
    );

    const body = await response.json();
    expect(body.events).toHaveLength(1);
    expect(body.events[0].id).toBe(7);
    expect(body.events[0].released).toBe(false);
    expect(body.events[0].artworkStatus).toBe("draft-only");
    expect(body.events[0].sessionOrdinal).toBe(1);
    expect(body.events[0].sessionCount).toBe(1);
  });

  it.each([
    ["the primary's title", true, "Primary recording"],
    ["no title when no recording is primary", false, null],
  ])("returns %s", async (_name, isPrimary, primaryTitle) => {
    prisma.catalogEvent.findMany.mockReset();
    prisma.catalogEvent.findMany
      .mockResolvedValueOnce([{ ...eventRow, recordings: [{ audioHash: primaryHash, isPrimary }] }])
      .mockResolvedValueOnce([{ dateYear: 2024 }])
      .mockResolvedValueOnce([eventRow]);

    const response = await getCatalogEvents(new NextRequest(`http://localhost/api/catalogs/${catalogId}/events`));

    const [event] = (await response.json()).events;
    expect(event.primaryTitle).toBe(primaryTitle);
    expect(event.recordingCount).toBe(1);
    // The download marker still follows the recording the event plays.
    expect(event.primaryAudioHash).toBe(primaryHash);
  });

  it("limits listener listings to published-visible event ids", async () => {
    requireCatalogEventsAccess.mockResolvedValue({
      userId: "listener-1",
      catalogGrant: grantForRole("listener"),
    });
    canViewEventArtworkCandidates.mockReturnValue(false);

    const response = await getCatalogEvents(new NextRequest(`http://localhost/api/catalogs/${catalogId}/events`));

    expect(response.status).toBe(200);
    expect(getPublishedVisibleEventIds).toHaveBeenCalledWith(prisma, catalogId);
    expect(prisma.catalogEvent.count).toHaveBeenCalledWith({
      where: {
        workflowGroupId: catalogId,
        id: { in: [7] },
      },
    });
    expect((await response.json()).events[0].artworkStatus).toBe("none");
  });

  it("applies the text search filter to event title and location name", async () => {
    const response = await getCatalogEvents(
      new NextRequest(`http://localhost/api/catalogs/${catalogId}/events?search=%20Praha%20`)
    );

    expect(response.status).toBe(200);
    expect(prisma.catalogEvent.count).toHaveBeenCalledWith({
      where: {
        workflowGroupId: catalogId,
        OR: [
          { title: { contains: "Praha", mode: "insensitive" } },
          { location: { name: { contains: "Praha", mode: "insensitive" } } },
        ],
      },
    });
    expect(prisma.catalogEvent.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          workflowGroupId: catalogId,
          OR: [
            { title: { contains: "Praha", mode: "insensitive" } },
            { location: { name: { contains: "Praha", mode: "insensitive" } } },
          ],
        },
      })
    );
  });

  it("returns a lean, ordered sequence for detail navigation", async () => {
    prisma.catalogEvent.findMany.mockReset();
    prisma.catalogEvent.findMany.mockResolvedValueOnce([{ id: 7 }, { id: 8 }]).mockResolvedValueOnce([
      {
        id: 8,
        dateYear: 2025,
        dateMonth: 5,
        dateDay: 4,
        location: { id: 4, name: "Brno" },
      },
    ]);
    const response = await getCatalogEvents(
      new NextRequest(
        `http://localhost/api/catalogs/${catalogId}/events?sequence=true&current=7&sort=date&dir=asc`
      )
    );

    expect(response.status).toBe(200);
    expect(prisma.catalogEvent.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        orderBy: [
          { dateYear: "asc" },
          { dateMonth: "asc" },
          { dateDay: "asc" },
          { sessionIndex: "asc" },
          { id: "asc" },
        ],
        select: { id: true },
      })
    );
    expect(await response.json()).toMatchObject({
      previous: null,
      next: { id: 8, location: { name: "Brno" } },
      position: 1,
      total: 2,
    });
    expect(prisma.location.findMany).not.toHaveBeenCalled();
    expect(prisma.catalogEntry.findMany).not.toHaveBeenCalled();
    expect(prisma.recordingPlaybackProgress.findMany).not.toHaveBeenCalled();
  });
});
