import { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/db";

/** The list shows this many of the errors seen last. */
export const MAX_CLIENT_ERRORS = 100;

interface ClientErrorRow {
  message: string;
  digest: string | null;
  times: number;
  people: number;
  last_at: Date;
  url: string | null;
  stack: string | null;
  web_version: string | null;
}

/**
 * Errors reported by browsers in the last 30 days, one row for each.
 *
 * In production every error of a server component has the same message, so the
 * digest tells those apart. The page, version and stack are the newest known.
 */
export async function getClientErrors() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const found = await prisma.$queryRaw<ClientErrorRow[]>(Prisma.sql`
    SELECT message,
           digest,
           COUNT(*)::int AS times,
           COUNT(DISTINCT user_id)::int AS people,
           MAX(created_at) AS last_at,
           (ARRAY_AGG(url ORDER BY created_at DESC))[1] AS url,
           (ARRAY_AGG(stack ORDER BY created_at DESC) FILTER (WHERE stack IS NOT NULL))[1] AS stack,
           (ARRAY_AGG(context ->> 'webVersion' ORDER BY created_at DESC))[1] AS web_version
    FROM client_error_report
    WHERE created_at >= ${since}
    GROUP BY message, digest
    ORDER BY last_at DESC
    LIMIT ${MAX_CLIENT_ERRORS + 1}
  `);
  const rows = found.slice(0, MAX_CLIENT_ERRORS);
  const deploys = await prisma.webDeployLog.groupBy({
    by: ["webVersion"],
    where: { webVersion: { in: rows.flatMap((row) => row.web_version ?? []) } },
    _max: { deployedAt: true },
  });

  const errors = rows.map((row) => ({
    message: row.message,
    digest: row.digest,
    times: row.times,
    people: row.people,
    lastAt: row.last_at.toISOString(),
    path: row.url ? pathOf(row.url) : null,
    stack: row.stack,
    /** When the version it happened in was deployed. Older reports do not say which one it was. */
    versionFrom:
      deploys.find(({ webVersion }) => webVersion === row.web_version)?._max.deployedAt?.toISOString() ?? null,
  }));
  return { errors, hasMore: found.length > MAX_CLIENT_ERRORS };
}

/** Without the query, where people's searches are. Anybody can send a report, so the address can be anything. */
function pathOf(url: string): string {
  return URL.canParse(url, "http://localhost") ? new URL(url, "http://localhost").pathname : url;
}

export type ClientErrors = Awaited<ReturnType<typeof getClientErrors>>;
export type ClientError = ClientErrors["errors"][number];
