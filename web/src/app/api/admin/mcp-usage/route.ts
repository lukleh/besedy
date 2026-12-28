import { NextResponse } from 'next/server';
import { AuthError } from '@/lib/auth/permissions';
import { handlePrismaError } from '@/lib/api';
import { requireAdminCapability } from '@/lib/access/require-admin';
import { getMcpUsage } from '@/lib/mcp/usage-analytics';

export const dynamic = 'force-dynamic';

/** GET /api/admin/mcp-usage - Who used the MCP server in the last 30 days */
export async function GET() {
  try {
    await requireAdminCapability({ message: 'Admin access required' });
    return NextResponse.json({ usage: await getMcpUsage() });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }
    return handlePrismaError(error, 'MCP usage analytics', 'fetch');
  }
}
