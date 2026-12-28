import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";
import { AuditAction } from "@/generated/prisma/enums";
import { UserListQuerySchema } from "@/lib/validation/schemas";
import { validateSearchParams, handlePrismaError } from "@/lib/api";
import { requireAdminCapability } from "@/lib/access/require-admin";

export const dynamic = "force-dynamic";

interface UserActivityRow {
  id: string;
  last_played_at: Date | null;
  last_activity_at: Date | null;
}

/**
 * Last played (shown as "Last opened a recording") is the later of the latest
 * playback progress save and the latest audited audio stream or download.
 * The player saves progress every few seconds while a recording plays, and
 * offline listening saves when it syncs, but progress rows only exist since
 * they were introduced. The audit entries also cover the player's metadata
 * preload when a recording page opens and downloads, so it means the last
 * audio access, not a confirmed play. Last activity also counts
 * audited actions (user_id is always the actor), MCP tool calls, and the
 * last sign-in. GREATEST ignores NULLs.
 */
async function getUserActivity(userIds: string[]) {
  if (userIds.length === 0) return new Map<string, UserActivityRow>();
  const rows = await prisma.$queryRaw<UserActivityRow[]>`
    SELECT
      s.id,
      GREATEST(s.last_progress_at, s.last_audio_at) AS last_played_at,
      GREATEST(
        s.last_progress_at,
        s.last_login_at,
        s.last_audit_at,
        s.last_mcp_at,
        s.last_mcp_daily_at
      ) AS last_activity_at
    FROM (
      SELECT
        u.id,
        u.last_login_at,
        (SELECT max(p.updated_at) FROM recording_playback_progress p
          WHERE p.user_id = u.id) AS last_progress_at,
        (SELECT max(a.created_at) FROM audit_log a
          WHERE a.user_id = u.id
            AND a.action IN (
              ${AuditAction.AUDIO_STREAMED}::"AuditAction",
              ${AuditAction.AUDIO_DOWNLOADED}::"AuditAction"
            )) AS last_audio_at,
        (SELECT max(a.created_at) FROM audit_log a
          WHERE a.user_id = u.id) AS last_audit_at,
        (SELECT max(m.created_at) FROM mcp_tool_invocation m
          WHERE m.user_id = u.id) AS last_mcp_at,
        (SELECT max(d.last_used_at) FROM mcp_tool_usage_daily d
          WHERE d.actor_user_id = u.id) AS last_mcp_daily_at
      FROM users u
      WHERE u.id = ANY(${userIds})
    ) s
  `;
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * GET /api/admin/users - Everybody with an account, for system administrators
 * Query params: ?include=activity
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdminCapability({ message: "Unauthorized" });

    const queryResult = validateSearchParams(
      request.nextUrl.searchParams,
      UserListQuerySchema
    );
    if (!queryResult.success) return queryResult.response;

    const users = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        status: true,
        isSuperadmin: true,
        isAdmin: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });
    if (queryResult.data.include !== "activity") return NextResponse.json(users);

    const activity = await getUserActivity(users.map((user) => user.id));
    return NextResponse.json(
      users.map((user) => ({
        ...user,
        lastPlayedAt: activity.get(user.id)?.last_played_at ?? null,
        lastActivityAt: activity.get(user.id)?.last_activity_at ?? null,
      }))
    );
  } catch (error) {
    return handlePrismaError(error, "users", "fetch");
  }
}
