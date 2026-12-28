import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/db';

interface UsageRow {
  actor_user_id: string;
  name: string | null;
  email: string | null;
  client_name: string | null;
  calls: number;
  errors: number;
  last_used_at: Date;
}

/**
 * Who asked from their AI assistant in the last 30 days, and from which one.
 * By the client's name, because every installation registers its own ID.
 */
export async function getMcpUsage() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const rows = await prisma.$queryRaw<UsageRow[]>(Prisma.sql`
    SELECT usage.actor_user_id,
           users.name,
           users.email,
           usage.client_name,
           SUM(usage.calls)::int AS calls,
           COALESCE(SUM(usage.calls) FILTER (WHERE usage.outcome <> 'SUCCESS'), 0)::int AS errors,
           MAX(usage.last_used_at) AS last_used_at
    FROM mcp_tool_usage usage
    LEFT JOIN users ON users.id = usage.actor_user_id
    WHERE usage.occurred_at >= ${since}
    GROUP BY usage.actor_user_id, users.name, users.email, usage.client_name
    ORDER BY calls DESC, last_used_at DESC
  `);
  return rows.map((row) => ({
    userId: row.actor_user_id,
    /** Null once the account is deleted. */
    person: row.name ?? row.email,
    client: row.client_name,
    calls: row.calls,
    errors: row.errors,
    lastUsedAt: row.last_used_at.toISOString(),
  }));
}

export type McpUsage = Awaited<ReturnType<typeof getMcpUsage>>[number];
