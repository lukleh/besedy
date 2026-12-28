import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  loadOverview: vi.fn(),
  visibleEvents: vi.fn(),
  db: {
    $queryRaw: vi.fn(),
    user: { findMany: vi.fn() },
    transcriptWorkspace: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ default: mocks.db }));
vi.mock("@/lib/catalog-events/visibility", () => ({ getPublishedVisibleEventIds: mocks.visibleEvents }));
vi.mock("@/lib/correction/overview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/correction/overview")>()),
  loadCorrectionOverview: mocks.loadOverview,
}));

import { loadCorrectionAdminOverview } from "@/lib/correction/admin-overview";

const item = (name: string, eventId: number | null, workspaceId: string | null = null) => ({
  workspaceId,
  recording: { audioHash: `hash-${name}`, title: `Title ${name}`, eventId, durationSeconds: 60 },
});

/** One recording of each kind a host may see, and of each kind they may not. */
function catalog(canSeeUnreleased: boolean) {
  mocks.loadOverview.mockResolvedValue({
    summary: { byTab: {} },
    workspaces: [
      item("seen", 1, "ws-seen"),
      // Published, but its event is not released, so it comes without the event.
      item("secret-event", canSeeUnreleased ? 2 : null, "ws-secret-event"),
      // Its event is released, but the event's main recording is not published.
      item("secret-main", 3, "ws-secret-main"),
      ...(canSeeUnreleased ? [item("secret-live", 4, "ws-secret-live")] : []),
    ],
    notStarted: {
      total: 2,
      items: [item("seen-new", 5), item("secret-new", canSeeUnreleased ? 6 : null)],
    },
  });
  mocks.visibleEvents.mockResolvedValue([1, 5]);
  mocks.db.transcriptWorkspace.findMany.mockResolvedValue([
    { id: "ws-seen-old", audioHash: "hash-seen" },
    { id: "ws-seen-new-old", audioHash: "hash-seen-new" },
    { id: "ws-secret-event-old", audioHash: "hash-secret-event" },
    { id: "ws-secret-gone-old", audioHash: "hash-secret-gone" },
  ]);
  // Stands in for the database: rows only for the workspaces a query asks about.
  mocks.db.$queryRaw.mockImplementation(async (query: Prisma.Sql) => {
    if (!query.sql.includes('AS "lastAt"')) return [];
    const asked = query.values.find(Array.isArray) as string[];
    return [
      { workspaceId: "ws-secret-gone-old", actorKey: "petr", lastAt: new Date("2026-03-04T10:00:00Z") },
      { workspaceId: "ws-secret-event", actorKey: "jana", lastAt: new Date("2026-03-03T10:00:00Z") },
      { workspaceId: "ws-seen-old", actorKey: "jana", lastAt: new Date("2026-03-01T10:00:00Z") },
    ].filter((row) => asked.includes(row.workspaceId));
  });
  mocks.db.user.findMany.mockResolvedValue([
    { id: "jana", name: "Jana", email: null },
    { id: "petr", name: "Petr", email: null },
  ]);
}

const load = (canSeeUnreleased: boolean) =>
  loadCorrectionAdminOverview({ catalogId: "20251225_120000", actorKey: "u1", canSeeUnreleased });

describe("what the progress of transcript checks gives away", () => {
  beforeEach(() => vi.resetAllMocks());

  it("gives a host nothing that comes from hidden recordings, archived checks included", async () => {
    catalog(false);
    const result = await load(false);

    expect(result.workspaces.map((entry) => entry.workspaceId)).toEqual(["ws-seen"]);
    expect(result.notStarted.map((entry) => entry.recording.audioHash)).toEqual(["hash-seen-new"]);
    // Jana's later work and all of Petr's is on hidden recordings.
    expect(result.people).toEqual([
      expect.objectContaining({
        name: "Jana",
        lastAudioHash: "hash-seen",
        lastActivityAt: new Date("2026-03-01T10:00:00Z"),
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain("secret");
    // Hours and disputes are added up in the database, so it must not be asked either.
    const asked = mocks.db.$queryRaw.mock.calls.map(([query]) => JSON.stringify(query.values));
    expect(asked).toHaveLength(4);
    for (const values of asked) {
      expect(values).toContain("ws-seen");
      expect(values).not.toContain("secret");
    }
  });

  it("leaves nothing out for whoever sees unreleased material", async () => {
    catalog(true);
    const result = await load(true);

    expect(result.workspaces).toHaveLength(4);
    expect(result.notStarted).toHaveLength(2);
    expect(result.people.map((person) => [person.name, person.lastAudioHash])).toEqual([
      ["Petr", "hash-secret-gone"],
      ["Jana", "hash-secret-event"],
    ]);
  });
});
