import { getAdminCapability } from "@/lib/access/capabilities";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";
import IngestContent from "./ingest-content";
import { UploadResults } from "./upload-results";

/** System administrators upload here; curators and catalog administrators read how it turned out. */
export default async function IngestPage() {
  const { userId } = await requireSpravaPage("ingest");
  if ((await getAdminCapability(userId)).canAccessAdmin) return <IngestContent />;

  const archive = await requireArchive();
  return <UploadResults catalogId={archive.id} />;
}
