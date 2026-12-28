import { PeopleSection } from "@/components/people/people-section";
import { getAdminCapability } from "@/lib/access/capabilities";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";

export default async function PeoplePage() {
  const { userId } = await requireSpravaPage("people");
  const [archive, admin] = await Promise.all([requireArchive(), getAdminCapability(userId)]);

  return (
    <PeopleSection
      catalogId={archive.id}
      viewer={{ userId, isAdmin: admin.canAccessAdmin, isSuperadmin: admin.isSuperadmin }}
    />
  );
}
