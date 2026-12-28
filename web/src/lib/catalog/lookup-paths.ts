/** The lookup lists one catalog's metadata picks from. */
export type CatalogLookupResource = "recorders" | "locations" | "albums";

/** API collection of one lookup list. */
export function catalogLookupsApiPath(catalogId: string, resource: CatalogLookupResource): string {
  return `/api/catalogs/${catalogId}/metadata/${resource}`;
}
