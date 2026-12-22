import type { CatalogCapability } from "@/lib/access/capabilities";
import { canEditCatalogEvents } from "@/lib/policy/event";

/**
 * Which cards of the Manage catalog page the actor may see.
 *
 * The page is a set of separately gated cards rather than one permission: a
 * host manages access without seeing the catalog's configuration, and somebody
 * granted an export sees neither.
 */
export interface CatalogSettingsCards {
  transcriptExports: boolean;
  correctionGuide: boolean;
  configuration: boolean;
  eventHealth: boolean;
  access: boolean;
  lookups: boolean;
}

export function getCatalogSettingsCards(
  capability: CatalogCapability,
  catalogIsActive: boolean
): CatalogSettingsCards {
  return {
    transcriptExports: capability.canBulkExportTranscripts,
    correctionGuide: capability.canEditCorrectionGuide,
    configuration: capability.canManageCatalogConfiguration,
    eventHealth: canEditCatalogEvents(capability),
    access: capability.canManageAccess,
    // The lookup routes serve active catalogs only.
    lookups: capability.canManageLookups && catalogIsActive,
  };
}

/** Having any card is what opens the page, and what shows the links to it. */
export function canOpenCatalogSettings(cards: CatalogSettingsCards): boolean {
  return Object.values(cards).some(Boolean);
}
