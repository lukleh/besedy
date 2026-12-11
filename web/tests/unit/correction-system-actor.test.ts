import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  loadOverview: vi.fn(),
  db: {
    $queryRaw: vi.fn(),
    user: { findMany: vi.fn() },
    transcriptWorkspace: { findMany: vi.fn() },
    transcriptSpan: { findUnique: vi.fn() },
    transcriptSpanRevision: { findMany: vi.fn() },
    transcriptSpanDecision: { findMany: vi.fn() },
    transcriptSpanComment: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ default: mocks.db }));
vi.mock("@/lib/correction/overview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/correction/overview")>()),
  loadCorrectionOverview: mocks.loadOverview,
}));

import { loadCorrectionAdminOverview } from "@/lib/correction/admin-overview";
import { listSpanHistory } from "@/lib/correction/decision-service";
import { activityEventsSql } from "@/lib/correction/overview";
import {
  CARRIED_APPROVE_COMMAND,
  CARRIED_OVER_ACTOR_KEY,
  isCarriedOverActor,
} from "@/lib/correction/system-actor";

beforeEach(() => {
  vi.resetAllMocks();
});

describe("system actor", () => {
  it("tells the system's key from an account's", () => {
    expect(isCarriedOverActor(CARRIED_OVER_ACTOR_KEY)).toBe(true);
    expect(isCarriedOverActor("user-1")).toBe(false);
    expect(isCarriedOverActor(null)).toBe(false);
  });

  // The overviews build their people, a recording's contributors and its last
  // activity from this one list of actions, so the system is left out here.
  it("is left out of what people did in a workspace", () => {
    const query = activityEventsSql(["ws-1"]);
    const notes = query.sql.slice(query.sql.indexOf("FROM transcript_span_comment"));

    expect(notes).toContain("actor_key <> ?");
    expect(query.values.at(-1)).toBe(CARRIED_OVER_ACTOR_KEY);
  });
});

describe("work in an archived check", () => {
  const INPUT = { catalogId: "20251225_120000", actorKey: "admin-1", canSeeUnreleased: true };
  const overviewOf = (workspaces: Array<{ workspaceId: string; recording: { audioHash: string } }>) => ({
    summary: { byTab: {} },
    workspaces,
    notStarted: { total: 0, items: [] },
  });
  /** The four reads, in the order the loader starts them. */
  const queries = () => {
    const [activity, standing, pace, disputes] = mocks.db.$queryRaw.mock.calls.map(
      ([query]) => query as Prisma.Sql
    );
    return { activity, standing, pace, disputes };
  };

  beforeEach(() => {
    mocks.db.user.findMany.mockResolvedValue([
      { id: "user-jana", name: "Jana", email: null },
      { id: "user-petr", name: "Petr", email: null },
    ]);
  });

  it("still counts for the person, and says nothing about the live recording", async () => {
    mocks.loadOverview.mockResolvedValue(
      overviewOf([{ workspaceId: "ws-live", recording: { audioHash: "hash-live" } }])
    );
    mocks.db.transcriptWorkspace.findMany.mockResolvedValue([{ id: "ws-old", audioHash: "hash-old" }]);
    mocks.db.$queryRaw
      // What each person last did in each workspace, most recent first.
      .mockResolvedValueOnce([
        { workspaceId: "ws-old", actorKey: "user-jana", lastAt: new Date("2026-03-02T10:00:00Z") },
        { workspaceId: "ws-live", actorKey: "user-petr", lastAt: new Date("2026-03-01T10:00:00Z") },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ actorKey: "user-jana", seconds7d: 60, seconds30d: 90 }])
      .mockResolvedValueOnce([]);

    const result = await loadCorrectionAdminOverview(INPUT);

    expect(mocks.db.transcriptWorkspace.findMany).toHaveBeenCalledWith({
      where: { workflowGroupId: INPUT.catalogId, status: "ARCHIVED" },
      select: { id: true, audioHash: true },
    });
    expect(result.people).toEqual([
      {
        name: "Jana",
        lastActivityAt: new Date("2026-03-02T10:00:00Z"),
        lastAudioHash: "hash-old",
        approvedSeconds7d: 60,
        approvedSeconds30d: 90,
        waitingSeconds: 0,
        disputedCount: 0,
      },
      expect.objectContaining({ name: "Petr", lastAudioHash: "hash-live" }),
    ]);
    // Who has worked on a recording is read from its live check alone.
    expect(result.contributors).toEqual({
      "ws-live": [{ name: "Petr", lastActivityAt: new Date("2026-03-01T10:00:00Z"), waitingSeconds: 0 }],
    });

    const { activity, standing, pace, disputes } = queries();
    expect(activity.values).toContainEqual(["ws-live", "ws-old"]);
    expect(pace.values).toContainEqual(["ws-live", "ws-old"]);
    // What waits and what is disputed describe live checks.
    for (const query of [standing, disputes]) {
      expect(query.values).toContainEqual(["ws-live"]);
      expect(JSON.stringify(query.values)).not.toContain("ws-old");
    }
  });

  // A carried approval and its original are one listening. The original is
  // counted in the archived check, so its copy in the rebuilt one is not.
  it("does not count an approval again where it was carried to", async () => {
    mocks.loadOverview.mockResolvedValue(
      overviewOf([{ workspaceId: "ws-live", recording: { audioHash: "hash-live" } }])
    );
    mocks.db.transcriptWorkspace.findMany.mockResolvedValue([]);
    mocks.db.$queryRaw.mockResolvedValue([]);

    await loadCorrectionAdminOverview(INPUT);

    const { pace } = queries();
    expect(pace.sql).toContain("d.command_name <> ?");
    expect(pace.values).toContain(CARRIED_APPROVE_COMMAND);
  });

  it("lists a person whose only work is in an archived check", async () => {
    mocks.loadOverview.mockResolvedValue(overviewOf([]));
    mocks.db.transcriptWorkspace.findMany.mockResolvedValue([{ id: "ws-old", audioHash: "hash-old" }]);
    mocks.db.$queryRaw
      .mockResolvedValueOnce([
        { workspaceId: "ws-old", actorKey: "user-jana", lastAt: new Date("2026-03-02T10:00:00Z") },
      ])
      .mockResolvedValue([]);

    const result = await loadCorrectionAdminOverview(INPUT);

    expect(result.people.map((person) => person.name)).toEqual(["Jana"]);
    expect(result.contributors).toEqual({});
  });
});

describe("a carried approval in a segment's history", () => {
  it("is told apart from an approval made in this check", async () => {
    mocks.db.transcriptSpan.findUnique.mockResolvedValue({ workspaceId: "ws-live" });
    mocks.db.transcriptSpanRevision.findMany.mockResolvedValue([]);
    mocks.db.transcriptSpanComment.findMany.mockResolvedValue([]);
    mocks.db.transcriptSpanDecision.findMany.mockResolvedValue([
      {
        revisionId: "rev-1",
        actorKey: "user-jana",
        kind: "APPROVE",
        commandName: CARRIED_APPROVE_COMMAND,
        createdAt: new Date("2026-03-01T10:00:00Z"),
      },
      {
        revisionId: "rev-1",
        actorKey: "user-petr",
        kind: "APPROVE",
        commandName: "approve",
        createdAt: new Date("2026-03-05T10:00:00Z"),
      },
    ]);
    mocks.db.user.findMany.mockResolvedValue([
      { id: "user-jana", name: "Jana", email: null },
      { id: "user-petr", name: "Petr", email: null },
    ]);

    const history = await listSpanHistory("ws-live", "span-1");

    expect(history.map((entry) => [entry.actorName, entry.decision, entry.carriedOver])).toEqual([
      ["Jana", "APPROVE", true],
      ["Petr", "APPROVE", false],
    ]);
  });
});
