import { requireAdminPageAccess } from "@/lib/access/require-admin-page";
import McpUsageContent from "./mcp-usage-content";

export default async function McpUsagePage() {
  await requireAdminPageAccess();

  return <McpUsageContent />;
}
