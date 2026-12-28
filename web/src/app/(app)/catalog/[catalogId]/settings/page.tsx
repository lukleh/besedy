import { redirect } from "next/navigation";
import CatalogSettingsContent from "./catalog-settings-content";
import { getAdminCapability } from "@/lib/access/capabilities";
import { requireCatalogPageAccess } from "@/lib/access/catalog-page-access";
import { findActiveCatalog } from "@/lib/catalog/resolve-group";
import { canOpenCatalogSettings, getCatalogSettingsCards } from "@/lib/catalog/settings-cards";

interface CatalogSettingsPageProps {
  params: Promise<{ catalogId: string }>;
}

export default async function CatalogSettingsPage({
  params,
}: CatalogSettingsPageProps) {
  const { catalogId } = await params;

  const { capability, userId } = await requireCatalogPageAccess(catalogId, {
    activeCatalogOnly: false,
  });

  const cards = getCatalogSettingsCards(
    capability,
    (await findActiveCatalog(catalogId)) !== null
  );

  if (!canOpenCatalogSettings({ ...cards, access: false })) {
    // People moved to the administration; old links and bookmarks follow.
    redirect(cards.access ? "/admin/people" : `/catalog/${catalogId}`);
  }

  // Catalog paths and the default and active flags stay with system admins
  // even when a catalog grant opens the configuration card (ADR 0005).
  const canEditPathsAndFlags =
    cards.configuration && (await getAdminCapability(userId)).canAccessAdmin;

  return (
    <CatalogSettingsContent
      catalogId={catalogId}
      cards={cards}
      canEditPathsAndFlags={canEditPathsAndFlags}
      skipCatalogValidation
    />
  );
}
