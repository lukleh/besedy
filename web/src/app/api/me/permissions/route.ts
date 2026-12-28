import { NextResponse } from "next/server";
import {
  AuthError,
  requireAuth,
} from "@/lib/auth/permissions";
import { getAdminCapability } from "@/lib/access/capabilities";
import { getSpravaPageIds } from "@/lib/access/require-sprava-page";

export const dynamic = "force-dynamic";

/**
 * GET /api/me/permissions
 * Returns the current user's admin permissions and the administration pages
 * they may open, for client-side rendering
 */
export async function GET() {
  try {
    const userId = await requireAuth();
    const [capability, spravaPages] = await Promise.all([
      getAdminCapability(userId),
      getSpravaPageIds(userId),
    ]);

    return NextResponse.json({
      isSuperadmin: capability.isSuperadmin,
      isAdmin: capability.isAdmin,
      canAccessAdmin: capability.canAccessAdmin,
      spravaPages,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    console.error("Error fetching permissions:", error);
    return NextResponse.json(
      { error: "Failed to fetch permissions" },
      { status: 500 }
    );
  }
}
