import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { EnumCrudPage } from "@/components/settings/enum-crud-page";
import { Button } from "@/components/ui/button";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";
import type { CatalogLookupResource } from "@/lib/catalog/lookup-paths";

const LISTS: CatalogLookupResource[] = ["locations", "recorders", "albums"];

interface LookupsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** The lists that recordings and events pick from, one at a time. */
export default async function LookupsPage({ searchParams }: LookupsPageProps) {
  await requireSpravaPage("lookups");
  const [archive, t, { list }] = await Promise.all([
    requireArchive(),
    getTranslations("enums"),
    searchParams,
  ]);
  const active = LISTS.find((name) => name === list) ?? LISTS[0];

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">{t("title")}</h1>
      <nav aria-label={t("title")} className="flex flex-wrap gap-2">
        {LISTS.map((name) => (
          <Button key={name} variant={name === active ? "default" : "outline"} asChild>
            <Link href={`/admin/lookups?list=${name}`} aria-current={name === active ? "page" : undefined}>
              {t(name)}
            </Link>
          </Button>
        ))}
      </nav>
      {/* The key drops a half-typed name when another list is opened. */}
      <EnumCrudPage key={active} catalogId={archive.id} resource={active} />
    </div>
  );
}
