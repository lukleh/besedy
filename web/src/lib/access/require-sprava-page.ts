import { redirect } from "next/navigation";
import { getAdminCapability, getCatalogCapability } from "@/lib/access/capabilities";
import {
  ALL_SPRAVA_PAGE_IDS,
  catalogSpravaPageIds,
  spravaEntry,
  type SpravaPageId,
} from "@/lib/access/sprava-pages";
import { requireArchive } from "@/lib/archive";
import { getSession } from "@/lib/auth/session";
import { getCatalogSettingsCards } from "@/lib/catalog/settings-cards";

/** The administration pages a person may open. Each page still checks for itself. */
export async function getSpravaPageIds(userId: string): Promise<SpravaPageId[]> {
  if ((await getAdminCapability(userId)).canAccessAdmin) return ALL_SPRAVA_PAGE_IDS;

  const archive = await requireArchive();
  const capability = await getCatalogCapability(archive.id, userId);
  return catalogSpravaPageIds(getCatalogSettingsCards(capability, true));
}

/** For the layout: anybody with at least one page. */
export async function requireAnySpravaPage() {
  const session = await getSession();
  if (!session?.user?.id) redirect("/auth/signin");

  const pageIds = await getSpravaPageIds(session.user.id);
  if (pageIds.length === 0) redirect("/");
  return { userId: session.user.id, pageIds };
}

/** For a page: whoever may not open it goes to the first page they may. */
export async function requireSpravaPage(id: SpravaPageId) {
  const access = await requireAnySpravaPage();
  if (!access.pageIds.includes(id)) redirect(spravaEntry(access.pageIds)!.href);
  return access;
}
