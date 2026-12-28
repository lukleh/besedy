import { PeopleSection } from "@/components/people/people-section";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";

export default async function PeoplePage() {
  await requireSpravaPage("people");
  const archive = await requireArchive();

  return <PeopleSection catalogId={archive.id} />;
}
