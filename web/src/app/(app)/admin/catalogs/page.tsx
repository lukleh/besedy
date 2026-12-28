import { redirect } from "next/navigation";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";
import { BACK_TO_PARAM, resolveBackToPath, withBackTo } from "@/lib/navigation/back-to";

interface CatalogsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Opens Manage catalog of the configured archive. */
export default async function CatalogsPage({ searchParams }: CatalogsPageProps) {
  await requireSpravaPage("catalog");

  const archive = await requireArchive();
  const settings = `/catalog/${archive.id}/settings`;
  const origin = [(await searchParams)[BACK_TO_PARAM]].flat()[0];
  const backTo = resolveBackToPath(origin);
  redirect(backTo ? withBackTo(settings, backTo) : settings);
}
