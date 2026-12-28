import { CheckProgress } from "@/components/sprava/check-progress";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";

/** How far the transcript checks have got, for those who look after them. */
export default async function CheckProgressPage() {
  await requireSpravaPage("corrections");
  const archive = await requireArchive();

  return <CheckProgress catalogId={archive.id} />;
}
