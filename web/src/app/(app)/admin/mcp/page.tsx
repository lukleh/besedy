import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import McpUsageContent from "./mcp-usage-content";

export default async function McpUsagePage() {
  await requireSpravaPage("mcp");

  return <McpUsageContent />;
}
