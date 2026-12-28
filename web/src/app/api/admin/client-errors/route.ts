import { NextResponse } from "next/server";
import { AuthError } from "@/lib/auth/permissions";
import { handlePrismaError } from "@/lib/api";
import { requireAdminCapability } from "@/lib/access/require-admin";
import { getClientErrors } from "@/lib/client-errors";

export const dynamic = "force-dynamic";

/** GET /api/admin/client-errors - What went wrong in browsers in the last 30 days, same errors together */
export async function GET() {
  try {
    await requireAdminCapability({ message: "Admin access required" });
    return NextResponse.json({ errors: await getClientErrors() });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    return handlePrismaError(error, "client error reports", "fetch");
  }
}
