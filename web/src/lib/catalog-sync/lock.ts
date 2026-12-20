import type { Prisma } from '@/generated/prisma/client';

/** Serialize projection changes and ownership-sensitive cleanup on one session. */
export async function lockCatalogProjection(tx: Prisma.TransactionClient, catalogId: string) {
  const key = `catalog_sync:${catalogId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}));`;
}
