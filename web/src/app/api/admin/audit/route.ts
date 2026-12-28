import { NextRequest, NextResponse } from "next/server";
import { AuthError } from "@/lib/auth/permissions";
import { AuditAction } from "@/generated/prisma/enums";
import { handlePrismaError } from "@/lib/api";
import { requireAdminCapability } from "@/lib/access/require-admin";
import { getHistory } from "@/lib/audit/history";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/audit - The history of changes, newest first
 *
 * Query params:
 * - action: Only these actions (comma-separated)
 * - all: "1" adds signing in and reading to the changes
 * - q: Part of a person's name or e-mail address, or of an event's place and date
 * - from: Start date (ISO format)
 * - before: ID of the last entry already shown
 * - limit: Number of entries (default: 50, max: 200)
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdminCapability({ message: "Admin access required" });

    const { searchParams } = new URL(request.url);
    const from = searchParams.get("from");
    return NextResponse.json(
      await getHistory({
        actions: (searchParams.get("action") ?? "")
          .split(",")
          .filter((action): action is AuditAction => Object.hasOwn(AuditAction, action)),
        all: searchParams.get("all") === "1",
        search: (searchParams.get("q") ?? "").trim(),
        from: from ? new Date(from) : null,
        before: searchParams.get("before"),
        limit: Math.min(200, Math.max(1, parseInt(searchParams.get("limit") || "50", 10))),
      })
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    return handlePrismaError(error, "audit logs", "fetch");
  }
}
