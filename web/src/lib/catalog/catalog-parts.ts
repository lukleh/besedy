import type { CatalogCapability } from "@/lib/access/capabilities";

/** What a person finds on the Katalog page, beyond what only a system administrator sees. */
export interface CatalogParts {
  name: boolean;
  rules: "edit" | "read" | null;
  transcriptExport: boolean;
}

export function getCatalogParts(capability: CatalogCapability): CatalogParts {
  // Correctors read the rules where they work, so reading them opens nothing here.
  const readsRules = capability.canManageAccess || capability.canManageLookups;
  return {
    name: capability.canManageCatalogConfiguration,
    rules: capability.canEditCorrectionGuide ? "edit" : readsRules ? "read" : null,
    transcriptExport: capability.canBulkExportTranscripts,
  };
}
