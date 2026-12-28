import { canOpenCatalogSettings, type CatalogSettingsCards } from "@/lib/catalog/settings-cards";

/** The pages of the administration, in the order of its menu. */
export const SPRAVA_PAGES = [
  { id: "overview", href: "/admin", titleKey: "nav.dashboard" },
  { id: "people", href: "/admin/people", titleKey: "nav.people" },
  { id: "users", href: "/admin/users", titleKey: "nav.users" },
  { id: "catalog", href: "/admin/catalogs", titleKey: "nav.catalogs" },
  { id: "ingest", href: "/admin/ingest", titleKey: "nav.ingest" },
  { id: "corrections", href: "/admin/corrections", titleKey: "nav.corrections" },
  { id: "transcripts", href: "/admin/transcript-order", titleKey: "nav.transcripts" },
  { id: "audit", href: "/admin/audit", titleKey: "nav.auditLog" },
  { id: "mcp", href: "/admin/mcp", titleKey: "nav.mcpUsage" },
  { id: "clientErrors", href: "/admin/client-errors", titleKey: "nav.clientErrors" },
  { id: "webUpdates", href: "/admin/web-updates", titleKey: "nav.webUpdates" },
] as const;

export type SpravaPage = (typeof SPRAVA_PAGES)[number];
export type SpravaPageId = SpravaPage["id"];

export const ALL_SPRAVA_PAGE_IDS = SPRAVA_PAGES.map((page) => page.id);

/** The pages open to somebody who is not a system administrator. */
export function catalogSpravaPageIds(cards: CatalogSettingsCards): SpravaPageId[] {
  const open: SpravaPageId[] = [];
  if (cards.access) open.push("people");
  if (canOpenCatalogSettings({ ...cards, access: false })) open.push("catalog");
  return open;
}

/** Where the one link to the administration leads, and what it is called. */
export function spravaEntry(ids: readonly SpravaPageId[]) {
  const [first, ...others] = SPRAVA_PAGES.filter((page) => ids.includes(page.id));
  if (!first) return null;
  // Somebody with a single page is taken to that page, so the link says which.
  return { href: first.href, titleKey: others.length ? ("title" as const) : first.titleKey };
}
