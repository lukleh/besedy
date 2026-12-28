import { getAdminCapability } from "@/lib/access/capabilities";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";
import { OverviewContent } from "./overview-content";

export default async function OverviewPage() {
  const { userId } = await requireSpravaPage("overview");
  const [archive, admin] = await Promise.all([requireArchive(), getAdminCapability(userId)]);

  return (
    <OverviewContent
      catalogId={archive.id}
      viewer={{ userId, isAdmin: admin.canAccessAdmin, isSuperadmin: admin.isSuperadmin }}
    />
  );
}
