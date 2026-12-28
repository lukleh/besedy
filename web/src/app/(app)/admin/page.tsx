import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";
import { OverviewContent } from "./overview-content";

export default async function OverviewPage() {
  await requireSpravaPage("overview");
  const archive = await requireArchive();
  return <OverviewContent catalogId={archive.id} />;
}
