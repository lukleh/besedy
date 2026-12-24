import { randomInt, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { handlePrismaError } from '@/lib/api/errors';
import { handleCorrectionRouteError } from '@/lib/correction/route-errors';

// The routes answer by Prisma error code, and the pg adapter decides which code
// a PostgreSQL error gets. Mocked errors cannot notice when that changes.
// Explicit throwaway database only: the fixture rows stay behind.
const connectionString = process.env.DATABASE_ERRORS_TEST_DATABASE_URL;

describe.skipIf(!connectionString)('PostgreSQL errors as API responses', () => {
  let prisma: PrismaClient;
  const catalogId = `20990101_${String(randomInt(1_000_000)).padStart(6, '0')}`;
  const userId = `errors-${randomUUID()}`;
  let locationId: number;
  let otherLocationId: number;

  beforeAll(async () => {
    const database = decodeURIComponent(new URL(connectionString!).pathname.slice(1));
    if (!/^besedy_(?:test|correction_ci)$/.test(database)) {
      throw new Error('Database error tests require an explicitly disposable database name');
    }
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    await prisma.user.create({
      data: { id: userId, email: `${userId}@example.test`, status: 'ACTIVE' },
    });
    await prisma.workflowGroup.create({
      data: {
        id: catalogId,
        archivedCatalogPath: '/tmp/archived.csv',
        metadataCatalogPath: '/tmp/metadata.csv',
      },
    });
    const createLocation = (name: string) =>
      prisma.location.create({ data: { workflowGroupId: catalogId, name } });
    locationId = (await createLocation('First')).id;
    otherLocationId = (await createLocation('Second')).id;
    await prisma.catalogEvent.create({
      data: {
        workflowGroupId: catalogId,
        locationId,
        dateYear: 2026,
        createdById: userId,
        updatedById: userId,
      },
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  // PostgreSQL 18 reports ON DELETE RESTRICT as 23001, earlier versions as 23503.
  it.each([
    { resource: 'location', remove: () => prisma.location.delete({ where: { id: locationId } }) },
    { resource: 'user', remove: () => prisma.$transaction([prisma.user.delete({ where: { id: userId } })]) },
  ])('answers 409 when a $resource is still referenced', async ({ resource, remove }) => {
    const error: unknown = await remove().then(() => null, (reason: unknown) => reason);

    expect(error).toMatchObject({ code: 'P2003' });
    const response = handlePrismaError(error, resource, 'delete');
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe(
      `Cannot delete ${resource}: it is referenced by existing records`,
    );
  });

  it('answers a deadlock in a correction as a busy transcript', async () => {
    let locked = 0;
    let release!: () => void;
    const bothLocked = new Promise<void>((resolve) => { release = resolve; });
    const updateInOrder = (first: number, second: number) =>
      prisma.$transaction(async (tx) => {
        await tx.location.update({ where: { id: first }, data: { updatedAt: new Date() } });
        locked += 1;
        if (locked === 2) release();
        await bothLocked;
        await tx.location.update({ where: { id: second }, data: { updatedAt: new Date() } });
      }, { timeout: 15_000 });

    const results = await Promise.allSettled([
      updateInOrder(locationId, otherLocationId),
      updateInOrder(otherLocationId, locationId),
    ]);

    const failures = results.filter((result) => result.status === 'rejected');
    expect(failures).toHaveLength(1);
    expect(failures[0].reason).toMatchObject({ code: 'P2034' });
    const response = handleCorrectionRouteError(failures[0].reason, 'update');
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('WORKSPACE_LOCKED');
  });
});
