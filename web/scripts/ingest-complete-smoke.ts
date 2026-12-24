/**
 * Real PostgreSQL coverage for what the host worker's completion report does:
 * the event, its recordings and the metadata after an upload, and everything
 * the web owns about a recording after its removal. The worker is played by
 * this script, which writes the catalog CSVs and posts the report.
 * Run against a migrated throwaway database with:
 * DATABASE_URL=... npm run test:ingest-complete-smoke
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { CATALOG_CSV_VALIDATION } from '@/lib/catalog-sync/csv-contract';

function catalogCsv(kind: keyof typeof CATALOG_CSV_VALIDATION, rows: Record<string, string>[]) {
  const headers = CATALOG_CSV_VALIDATION[kind].requiredHeaders;
  return [headers, ...rows.map(row => headers.map(header => row[header] ?? ''))]
    .map(line => `${line.join(',')}\n`).join('');
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  assert(connectionString, 'DATABASE_URL must name a migrated throwaway database');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'besedy-ingest-complete-'));
  const catalogId = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  const secret: string = randomUUID();
  process.env.BESEDY_ARCHIVE_ID = catalogId;
  process.env.BESEDY_JOB_SERVICE_SECRET = secret;
  // The route's shared API helpers load the sign-in setup, which needs an origin.
  process.env.BETTER_AUTH_URL = 'http://localhost:3000';
  const hash = () => createHash('sha256').update(randomUUID()).digest('hex');
  const existing = hash();
  const first = hash();
  const samePlace = hash();
  const chosen = hash();
  const metadataPath = path.join(root, 'metadata.csv');
  const archivedPath = path.join(root, 'archived.csv');
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  const { POST } = await import('@/app/api/internal/ingest/[intakeId]/complete/route');

  /** The pipeline's last word before it reports: both CSVs hold these recordings. */
  async function writeCatalog(hashes: string[]) {
    const common = { Duration: '00:00:01', added_at: '2026-01-01T00:00:00Z' };
    await fs.writeFile(metadataPath, catalogCsv('metadata', hashes.map(audioHash => ({
      ...common, Hash: audioHash, 'Hash Algorithm': 'pcm-s16le-16000hz-mono-sha256-v1',
      'Full Path': `/audio/${audioHash}.wav`,
    }))));
    await fs.writeFile(archivedPath, catalogCsv('archived', hashes.map(audioHash => ({
      ...common, Hash: audioHash, 'Original Path': `/audio/${audioHash}.wav`,
      'Compressed Path': `/audio/${audioHash}.webm`,
    }))));
  }

  /** The body of `IngestCompletionReport.to_payload()` in besedy/lib/internal_ingest_client.py. */
  async function report(intakeId: string, status: 'SUCCEEDED' | 'REMOVED', audioHash: string, bearer = secret) {
    const response = await POST(
      new NextRequest(`http://localhost/api/internal/ingest/${intakeId}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ status, audioHash, errorCode: null, errorMessage: null }),
      }),
      { params: Promise.resolve({ intakeId }) },
    );
    return { status: response.status, body: await response.json() };
  }

  /** Everything the web holds about one recording. */
  async function rowsOf(audioHash: string) {
    const where = { workflowGroupId: catalogId, audioHash };
    const [entry, links, metadata, bookmarks, progress, notifications] = await Promise.all([
      client.catalogEntry.findMany({ where, select: { audioHash: true, isPublished: true } }),
      client.catalogEventRecording.findMany({ where, select: { eventId: true, isPrimary: true } }),
      client.audioMetadata.findMany({ where }),
      client.recordingBookmark.findMany({ where }),
      client.recordingPlaybackProgress.findMany({ where: { audioHash } }),
      client.recordingNotification.findMany({ where: { catalogId, audioHash } }),
    ]);
    return { entry, links, metadata, bookmarks, progress, notifications };
  }
  const nothing = { entry: [], links: [], metadata: [], bookmarks: [], progress: [], notifications: [] };

  try {
    await writeCatalog([existing]);
    await client.workflowGroup.create({
      data: { id: catalogId, metadataCatalogPath: metadataPath, archivedCatalogPath: archivedPath },
    });
    const admin = await client.user.create({ data: { email: `admin-${catalogId}@smoke.test`, isAdmin: true } });
    const listener = await client.user.create({ data: { email: `listener-${catalogId}@smoke.test` } });
    const location = await client.location.create({ data: { workflowGroupId: catalogId, name: 'Smoke Hall' } });
    const recorder = await client.recorder.create({ data: { workflowGroupId: catalogId, name: 'Smoke Recorder' } });
    const place = { locationId: location.id, dateYear: 2025, dateMonth: 3, dateDay: 14 };
    const upload = (extra: { recorderId?: number; targetEventId?: number } = {}) => client.recordingIntake.create({
      data: {
        workflowGroupId: catalogId, requestedById: admin.id, status: 'RUNNING',
        originalFilename: 'talk.wav', storedFilename: 'source.wav', expectedSizeBytes: BigInt(1),
        ...place, ...extra,
      },
    });
    const events = () => client.catalogEvent.findMany({ where: { workflowGroupId: catalogId } });

    // The first upload for a place and date creates its unreleased event.
    const firstIntake = await upload({ recorderId: recorder.id });
    await writeCatalog([existing, first]);
    assert.equal((await report(firstIntake.id, 'SUCCEEDED', first, 'wrong')).status, 401);
    assert.deepEqual(await rowsOf(first), nothing, 'a report without the job secret must change nothing');

    const created = await report(firstIntake.id, 'SUCCEEDED', first);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.ok, true);
    assert.equal((await events()).length, 1, 'the upload must create one event');
    const [event] = await events();
    assert.equal(event.released, false);
    assert.deepEqual(
      { locationId: event.locationId, dateYear: event.dateYear, dateMonth: event.dateMonth, dateDay: event.dateDay },
      place,
    );
    assert.equal(created.body.postIngestEventId, event.id);
    assert.equal(created.body.intake.status, 'SUCCEEDED');
    assert.equal(created.body.intake.eventId, event.id);
    const firstRows = await rowsOf(first);
    assert.equal(firstRows.entry.length, 1, 'the synced catalog must show the recording');
    assert.deepEqual(firstRows.links, [{ eventId: event.id, isPrimary: true }]);
    assert.equal(firstRows.metadata.length, 1);
    const { locationId, dateYear, dateMonth, dateDay, recorderId } = firstRows.metadata[0];
    assert.deepEqual({ locationId, dateYear, dateMonth, dateDay, recorderId }, { ...place, recorderId: recorder.id });

    // The worker repeats a report whose response was lost.
    const repeated = await report(firstIntake.id, 'SUCCEEDED', first);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.alreadyFinal, true);
    assert.equal(repeated.body.postIngestEventId, event.id);
    assert.deepEqual(await events(), [event], 'a repeated report must not create or change an event');
    assert.deepEqual(await rowsOf(first), firstRows, 'a repeated report must not add or change rows');

    // A second upload for the same place and date, made without a choice, is
    // left for the administrator to assign.
    const samePlaceIntake = await upload();
    await writeCatalog([existing, first, samePlace]);
    const undecided = await report(samePlaceIntake.id, 'SUCCEEDED', samePlace);
    assert.equal(undecided.body.intake.status, 'SUCCEEDED');
    assert.equal(undecided.body.intake.errorCode, 'event_exists');
    assert.equal(undecided.body.intake.eventId, null);
    assert.equal((await events()).length, 1);
    const undecidedRows = await rowsOf(samePlace);
    assert.deepEqual(undecidedRows.links, []);
    assert.equal(undecidedRows.metadata[0].locationId, location.id);

    // One that chose the event joins it as a further recording.
    const chosenIntake = await upload({ targetEventId: event.id });
    await writeCatalog([existing, first, samePlace, chosen]);
    const joined = await report(chosenIntake.id, 'SUCCEEDED', chosen);
    assert.equal(joined.body.intake.eventId, event.id);
    assert.equal(joined.body.intake.errorCode, null);
    assert.equal(joined.body.postIngestEventId, null, 'only the event a recording created may run the command');
    assert.equal((await events()).length, 1);
    assert.deepEqual((await rowsOf(chosen)).links, [{ eventId: event.id, isPrimary: false }]);
    assert.deepEqual((await rowsOf(first)).links, [{ eventId: event.id, isPrimary: true }]);

    // Listeners use the released event before its recordings are removed.
    await client.catalogEvent.update({ where: { id: event.id }, data: { released: true } });
    for (const audioHash of [first, samePlace, chosen]) {
      await client.recordingBookmark.create({
        data: { userId: listener.id, workflowGroupId: catalogId, audioHash, positionSec: 1 },
      });
      await client.recordingPlaybackProgress.create({ data: { userId: listener.id, audioHash, positionSec: 1 } });
      await client.recordingNotification.create({
        data: { userId: listener.id, catalogId, audioHash, batchId: randomUUID() },
      });
    }
    const remove = async (intakeId: string, audioHash: string, remaining: string[]) => {
      await client.recordingIntake.update({ where: { id: intakeId }, data: { status: 'REMOVING' } });
      await writeCatalog(remaining);
      const removed = await report(intakeId, 'REMOVED', audioHash);
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(removed.body.ok, true);
      assert.equal(removed.body.intake.status, 'REMOVED');
      assert.deepEqual(await rowsOf(audioHash), nothing, 'a removed recording must leave nothing behind');
    };
    const samePlaceBefore = await rowsOf(samePlace);
    const chosenBefore = await rowsOf(chosen);

    // The primary recording goes; the other one of the event takes its place.
    await remove(firstIntake.id, first, [existing, samePlace, chosen]);
    assert.deepEqual(await rowsOf(samePlace), samePlaceBefore, 'another recording must keep all its rows');
    assert.deepEqual(await rowsOf(chosen), {
      ...chosenBefore,
      entry: [{ audioHash: chosen, isPublished: true }],
      links: [{ eventId: event.id, isPrimary: true }],
    }, 'the event\'s other recording must become primary and keep the rest');
    assert.equal((await events())[0].released, true);

    // With no recording left the event stays, but listeners no longer see it.
    await remove(chosenIntake.id, chosen, [existing, samePlace]);
    assert.deepEqual(await rowsOf(samePlace), samePlaceBefore, 'another recording must keep all its rows');
    assert.deepEqual((await events()).map(({ id, released }) => ({ id, released })), [{ id: event.id, released: false }]);
    assert.equal((await rowsOf(existing)).entry.length, 1);

    console.log('Ingest completion checks passed: event, repeat, same place, chosen event, removal');
  } finally {
    try {
      // Metadata and events restrict the deletion of what they point at.
      const where = { workflowGroupId: catalogId };
      await client.audioMetadata.deleteMany({ where });
      await client.catalogEvent.deleteMany({ where });
      await client.recordingIntake.deleteMany({ where });
      await client.location.deleteMany({ where });
      await client.recorder.deleteMany({ where });
      await client.workflowGroup.deleteMany({ where: { id: catalogId } });
      await client.user.deleteMany({ where: { email: { endsWith: `-${catalogId}@smoke.test` } } });
    } finally {
      const { default: routeClient } = await import('@/lib/db');
      await Promise.all([client.$disconnect(), routeClient.$disconnect()]);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
