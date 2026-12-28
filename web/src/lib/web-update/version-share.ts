import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/db';
import { normalizeWebVersion } from '@/lib/service-worker/version';

/**
 * How many of the people seen in the last 30 days last came with the deployed
 * version of the web. Null when there is nothing to compare.
 */
export async function getWebVersionShare(): Promise<{
  current: number;
  seen: number;
} | null> {
  const version = normalizeWebVersion(process.env.WEB_VERSION);
  if (!version) return null;

  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [share] = await prisma.$queryRaw<{ current: number; seen: number }[]>(
    Prisma.sql`
      SELECT COUNT(*) FILTER (WHERE client_version = ${version})::int AS current,
             COUNT(*)::int AS seen
      FROM (
        SELECT DISTINCT ON (user_id) client_version
        FROM web_update_event
        WHERE event = 'CLIENT_SEEN'
          AND user_id IS NOT NULL
          AND created_at >= ${since}
        ORDER BY user_id, created_at DESC
      ) latest
    `,
  );
  return share.seen > 0 ? share : null;
}
