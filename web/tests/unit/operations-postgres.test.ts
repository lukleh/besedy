import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../src/generated/prisma/client";
import type { AuditAction } from "../../src/generated/prisma/enums";

vi.unmock("@/lib/db");

/**
 * What the Operations page reads, asked of a real database. Runs like the
 * invitation tests: opt-in, against the disposable database of the test stack.
 */
const connection = process.env.BESEDY_INVITATION_TEST_DATABASE_URL;

const run = randomUUID().slice(0, 8);
const catalogId = "20991107_000002";
const hash = randomUUID().replaceAll("-", "").repeat(2);
const place = `Žďár ${run}`;
const VERSION = `web-v2-${"a1".repeat(20)}`;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

let db: PrismaClient;
let history: typeof import("../../src/lib/audit/history");
let log: typeof import("../../src/lib/audit/logger");
const users: Record<"jana" | "admin", string> = { jana: "", admin: "" };
let eventId = 0;

/** What the history says about this run's own entries, newest first. */
async function find(search: string, more: Partial<import("../../src/lib/audit/history").HistoryQuery> = {}) {
  return history.getHistory({ actions: [], all: false, search, from: null, before: null, limit: 50, ...more });
}
const actions = (logs: { action: string }[]) => logs.map(({ action }) => action).sort();

describe.skipIf(!connection)("what the Operations page reads from PostgreSQL", () => {
  beforeAll(async () => {
    if (new URL(connection!).pathname !== "/besedy_test") throw new Error("Needs the disposable test database");
    process.env.DATABASE_URL = connection;
    process.env.APP_ENV = "test";
    db = (await import("../../src/lib/db")).default;
    history = await import("../../src/lib/audit/history");
    log = await import("../../src/lib/audit/logger");

    await db.workflowGroup.create({
      data: { id: catalogId, label: "Operations", archivedCatalogPath: "/unused", metadataCatalogPath: "/unused" },
    });
    users.admin = (await db.user.create({ data: { name: `Admin ${run}`, email: `admin-${run}@example.com` } })).id;
    users.jana = (await db.user.create({ data: { name: `Jana Dvořáková ${run}`, email: `jd-${run}@example.com` } })).id;
    const location = await db.location.create({ data: { workflowGroupId: catalogId, name: place } });
    const event = await db.catalogEvent.create({
      data: {
        workflowGroupId: catalogId,
        locationId: location.id,
        dateYear: 2026,
        dateMonth: 12,
        dateDay: 14,
        createdById: users.admin,
        updatedById: users.admin,
        recordings: { create: { audioHash: hash } },
      },
    });
    eventId = event.id;
    const intake = await db.recordingIntake.create({
      data: {
        workflowGroupId: catalogId,
        originalFilename: `${run}.wav`,
        storedFilename: "source.wav",
        expectedSizeBytes: 1,
        status: "FAILED",
        locationId: location.id,
        dateYear: 2026,
        dateMonth: 12,
        dateDay: 14,
      },
    });

    const actorId = users.admin;
    await log.logCatalogAccessEvent({
      action: "CATALOG_ACCESS_GRANTED",
      actorId,
      accessResourceId: `${users.jana}:${catalogId}`,
      targetUserId: users.jana,
      targetEmail: `jd-${run}@example.com`,
      catalogId,
      role: "reader",
      details: { targetUserId: users.jana },
    });
    await log.logPendingCatalogGrantEvent({
      action: "PENDING_CATALOG_GRANT_CREATED",
      actorId,
      resourceId: `other-${run}:${catalogId}`,
      email: `other-${run}@example.com`,
      catalogId,
      role: "reader",
    });
    await log.logAuditEvent({
      userId: actorId,
      action: "TRANSCRIPT_CORRECTION_STARTED",
      resource: "transcript_correction",
      resourceId: hash,
      catalogId,
    });
    await log.logAuditEvent({
      userId: actorId,
      action: "EVENT_ARTWORK_CREATED",
      resource: "event_artwork",
      resourceId: "cover",
      catalogId,
      payload: { eventId },
    });
    await log.logContentEvent({
      action: "RECORDING_INGEST_REQUESTED",
      actorId,
      resource: "recording_intake",
      resourceId: intake.id,
      catalogId,
      payload: { title: `${run}.wav` },
    });
    await log.logTranscriptViewed(users.jana, hash, catalogId);
    await log.logAudioStreamed(users.jana, hash, catalogId);
    await log.logLogin(users.jana);
    await log.logLoginFailed(`jd-${run}@example.com`, { reason: "not_authorized" });
  });

  afterAll(async () => {
    if (!db) return;
    const own = { in: Object.values(users) };
    await db.auditLog.deleteMany({
      where: { OR: [{ userId: own }, { details: { path: ["email"], equals: `jd-${run}@example.com` } }] },
    });
    await db.clientErrorReport.deleteMany({ where: { message: { contains: run } } });
    await db.mcpToolInvocation.deleteMany({ where: { actorUserId: own } });
    await db.webUpdateEvent.deleteMany({ where: { userId: own } });
    await db.webDeployLog.deleteMany({ where: { webVersion: VERSION } });
    await db.recordingIntake.deleteMany({ where: { workflowGroupId: catalogId } });
    await db.catalogEvent.deleteMany({ where: { workflowGroupId: catalogId } });
    await db.location.deleteMany({ where: { workflowGroupId: catalogId } });
    await db.workflowGroup.delete({ where: { id: catalogId } });
    await db.user.deleteMany({ where: { id: own } });
    await db.$disconnect();
  });

  it("finds what was done to a person by their name, without accents, and nothing about others", async () => {
    const { logs } = await find(`jana dvorakova ${run}`);
    expect(actions(logs)).toEqual(["CATALOG_ACCESS_GRANTED", "LOGIN_FAILED"]);
    const [refused, granted] = logs;
    expect(granted.subject).toEqual({ person: `Jana Dvořáková ${run}` });
    expect(granted.user?.name).toBe(`Admin ${run}`);
    // The address that was refused, not the name of whoever has it now.
    expect(refused.subject).toEqual({ person: `jd-${run}@example.com` });
  });

  it("adds what the person read only when asked, and never each piece of audio", async () => {
    const { logs } = await find(`jd-${run}`, { all: true });
    expect(actions(logs)).toEqual(["CATALOG_ACCESS_GRANTED", "LOGIN", "LOGIN_FAILED", "TRANSCRIPT_VIEWED"]);
    // Signing in is about nobody else.
    expect(logs.find(({ action }) => action === "LOGIN")?.subject).toEqual({});
  });

  it("finds everything about an event by its place and date", async () => {
    const { logs } = await find(`zdar ${run} 14. 12. 2026`);
    expect(actions(logs)).toEqual([
      "EVENT_ARTWORK_CREATED",
      "RECORDING_INGEST_REQUESTED",
      "TRANSCRIPT_CORRECTION_STARTED",
    ]);
    for (const { subject } of logs) {
      expect(subject.place).toEqual({ name: place, year: 2026, month: 12, day: 14 });
    }
    expect(logs.filter(({ subject }) => subject.uploadFailed).map(({ action }) => action)).toEqual([
      "RECORDING_INGEST_REQUESTED",
    ]);
    expect((await find(`zdar ${run} 15. 12. 2026`)).logs).toEqual([]);
  });

  it("goes through all entries once, also when new ones arrive in between", async () => {
    const all = (await find(run)).logs.map(({ id }) => id);
    expect(all).toHaveLength(6);

    const first = await find(run, { limit: 2 });
    expect(first.hasMore).toBe(true);
    await log.logUserEvent("USER_BLOCKED", users.admin, users.jana);
    const rest = await find(run, { limit: 4, before: first.logs[1].id });
    expect(rest.hasMore).toBe(false);
    expect([...first.logs, ...rest.logs].map(({ id }) => id)).toEqual(all);
  });

  it("never shows an ID in place of words", async () => {
    const gone = await db.user.create({ data: { name: `Gone ${run}`, email: `gone-${run}@example.com` } });
    const untitled = "c".repeat(56) + run;
    await log.logAccessDenied(users.jana, "catalog", catalogId);
    await log.logAccessDenied(users.jana, "event_artwork", String(eventId));
    await log.logAccessDenied(users.jana, "audio", untitled);
    await log.logSuperadminAccess(users.jana, "catalog", catalogId);
    // An entry without an address, about somebody who is no longer here.
    await log.logUserEvent("USER_UNBLOCKED", users.jana, gone.id);
    await db.user.delete({ where: { id: gone.id } });

    const { logs } = await find(`jd-${run}`, { all: true, limit: 5 });
    const said = logs.map(({ action, resource, subject }) => `${action} ${resource} ${JSON.stringify(subject)}`);
    expect(said.sort()).toEqual([
      "ACCESS_DENIED audio {}",
      "ACCESS_DENIED catalog {}",
      `ACCESS_DENIED event_artwork ${JSON.stringify({ place: { name: place, year: 2026, month: 12, day: 14 } })}`,
      "SUPERADMIN_ACCESS catalog {}",
      'USER_UNBLOCKED user {"isDeletedPerson":true}',
    ]);
  });

  it("answers for one action since a given time", async () => {
    const only = { actions: ["AUDIO_STREAMED"] as AuditAction[] };
    expect(actions((await find("", { ...only, from: minutesAgo(5) })).logs)).toContain("AUDIO_STREAMED");
    expect((await find("", { ...only, from: minutesAgo(-5) })).logs).toEqual([]);
  });

  it("puts the same errors together, with the newest page, version and stack", async () => {
    const { getClientErrors } = await import("../../src/lib/client-errors");
    const deployedAt = minutesAgo(60);
    await db.webDeployLog.create({ data: { gitCommit: "a".repeat(40), webVersion: VERSION, deployedAt } });
    const message = `Boom ${run}`;
    const newest = minutesAgo(1);
    await db.clientErrorReport.createMany({
      data: [
        { message, userId: users.jana, stack: "old", url: "http://localhost/catalog", createdAt: minutesAgo(9) },
        { message, userId: users.jana, stack: "new", createdAt: minutesAgo(5) },
        {
          message,
          userId: users.admin,
          url: "http://localhost/catalog/c/event/1?q=secret",
          context: { webVersion: VERSION },
          createdAt: newest,
        },
        { message, url: "/catalog?q=secret", createdAt: minutesAgo(3) },
        { message, digest: "another", createdAt: minutesAgo(2) },
        { message: `Long ago ${run}`, createdAt: minutesAgo(31 * 24 * 60) },
      ],
    });
    const own = (await getClientErrors()).errors.filter((error) => error.message.includes(run));
    expect(own).toEqual([
      {
        message,
        digest: null,
        times: 4,
        people: 2,
        lastAt: newest.toISOString(),
        path: "/catalog/c/event/1",
        stack: "new",
        versionFrom: deployedAt.toISOString(),
      },
      expect.objectContaining({ digest: "another", times: 1, people: 0, stack: null, versionFrom: null }),
    ]);
  });

  it("counts questions by person and the name of their assistant", async () => {
    const { getMcpUsage } = await import("../../src/lib/mcp/usage-analytics");
    const call = { actorUserId: users.jana, userId: users.jana, toolName: "who_am_i", durationMs: 1 };
    const newest = minutesAgo(1);
    await db.mcpToolInvocation.createMany({
      data: [
        { ...call, clientId: "one", clientName: "Claude", outcome: "SUCCESS", createdAt: minutesAgo(3) },
        { ...call, clientId: "two", clientName: "Claude", outcome: "DENIED", createdAt: newest },
        { ...call, clientId: "three", clientName: "ChatGPT", outcome: "SUCCESS", createdAt: minutesAgo(2) },
        { ...call, clientId: "one", clientName: "Claude", outcome: "ERROR", createdAt: minutesAgo(31 * 24 * 60) },
      ],
    });
    const own = (await getMcpUsage()).filter(({ userId }) => userId === users.jana);
    expect(own).toEqual([
      {
        userId: users.jana,
        person: `Jana Dvořáková ${run}`,
        client: "Claude",
        calls: 2,
        errors: 1,
        lastUsedAt: newest.toISOString(),
      },
      expect.objectContaining({ client: "ChatGPT", calls: 1, errors: 0 }),
    ]);
  });

  it("counts people by the version they last came with", async () => {
    const { getWebVersionShare } = await import("../../src/lib/web-update/version-share");
    vi.stubEnv("WEB_VERSION", VERSION);
    const before = (await getWebVersionShare()) ?? { current: 0, seen: 0 };
    const seen = { event: "CLIENT_SEEN" as const, attemptId: run };
    await db.webUpdateEvent.createMany({
      data: [
        { ...seen, userId: users.jana, clientVersion: "older", createdAt: minutesAgo(9) },
        { ...seen, userId: users.jana, clientVersion: VERSION, createdAt: minutesAgo(1) },
        { ...seen, userId: users.admin, clientVersion: VERSION, createdAt: minutesAgo(9) },
        { ...seen, userId: users.admin, clientVersion: "older", createdAt: minutesAgo(1) },
      ],
    });
    expect(await getWebVersionShare()).toEqual({ current: before.current + 1, seen: before.seen + 2 });
  });
});
