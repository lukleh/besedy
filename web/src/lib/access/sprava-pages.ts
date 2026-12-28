import type { CatalogCapability } from "@/lib/access/capabilities";
import { getCatalogParts } from "@/lib/catalog/catalog-parts";

/** The pages of the administration, in the order of its menu. */
export const SPRAVA_PAGES = [
  { id: "overview", href: "/admin", titleKey: "nav.dashboard" },
  { id: "people", href: "/admin/people", titleKey: "nav.people" },
  { id: "users", href: "/admin/users", titleKey: "nav.users" },
  { id: "ingest", href: "/admin/ingest", titleKey: "nav.ingest" },
  { id: "corrections", href: "/admin/corrections", titleKey: "nav.corrections" },
  { id: "lookups", href: "/admin/lookups", titleKey: "nav.lookups" },
  { id: "catalog", href: "/admin/catalog", titleKey: "nav.catalog" },
  { id: "audit", href: "/admin/audit", titleKey: "nav.auditLog" },
  { id: "mcp", href: "/admin/mcp", titleKey: "nav.mcpUsage" },
  { id: "clientErrors", href: "/admin/client-errors", titleKey: "nav.clientErrors" },
  { id: "webUpdates", href: "/admin/web-updates", titleKey: "nav.webUpdates" },
] as const;

export type SpravaPage = (typeof SPRAVA_PAGES)[number];
export type SpravaPageId = SpravaPage["id"];

export const ALL_SPRAVA_PAGE_IDS = SPRAVA_PAGES.map((page) => page.id);

/** Who looks after the transcript checks. Correcting alone is not enough. */
export function canSeeCheckProgress(capability: CatalogCapability): boolean {
  return capability.canManageAccess || capability.canPublishTranscript;
}

/** The pages open to somebody who is not a system administrator. */
export function catalogSpravaPageIds(capability: CatalogCapability): SpravaPageId[] {
  const parts = getCatalogParts(capability);
  const open: SpravaPageId[] = [];
  if (capability.canManageAccess) open.push("people");
  if (canSeeCheckProgress(capability)) open.push("corrections");
  if (capability.canManageLookups) open.push("lookups");
  if (parts.name || parts.rules || parts.transcriptExport) open.push("catalog");
  return open;
}

/** Where the one link to the administration leads, and what it is called. */
export function spravaEntry(ids: readonly SpravaPageId[]) {
  const [first, ...others] = SPRAVA_PAGES.filter((page) => ids.includes(page.id));
  if (!first) return null;
  if (others.length) return { href: first.href, titleKey: "title" as const };
  // Somebody with a single page is taken to that page, so the link says which.
  // The Katalog page alone means only the transcript download is open there.
  const titleKey = first.id === "catalog" ? ("nav.transcriptExport" as const) : first.titleKey;
  return { href: first.href, titleKey };
}
