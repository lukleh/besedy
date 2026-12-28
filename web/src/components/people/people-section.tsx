"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Check, ChevronRight, Loader2, Plus, Search, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ResponsiveSelect,
  ResponsiveSelectContent,
  ResponsiveSelectItem,
  ResponsiveSelectTrigger,
  ResponsiveSelectValue,
} from "@/components/ui/responsive-select";
import type { CatalogRole } from "@/generated/prisma/enums";
import { CATALOG_ROLES } from "@/lib/policy/catalog-permissions";
import { getStableAccessData } from "@/lib/query/auth-sensitive";
import { cn } from "@/lib/utils";
import { AddPersonDialog } from "./add-person-dialog";
import { usePeople, type PeoplePermissions, type Person } from "./people-data";
import { PersonDialog } from "./person-dialog";

type Filter = "all" | CatalogRole | "waiting" | "removed";

/** Longer lists start folded, so that what follows on the page stays in reach. */
const FOLDED_LENGTH = 15;

interface PeopleSectionProps {
  catalogId: string;
  /** The heading is the page's own when nothing else is on the page. */
  heading?: "h1" | "h2";
}

/**
 * Who has access to the catalog, and adding or changing it.
 *
 * Loads its own data and takes what the viewer may change from the server's
 * answer, so a page only has to place it.
 */
export function PeopleSection({ catalogId, heading: Heading = "h2" }: PeopleSectionProps) {
  const t = useTranslations("people");
  const query = usePeople(catalogId);
  // Kept when a refresh fails: an open form must not vanish with what was typed.
  const data = getStableAccessData(query);

  if (query.isPending) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="space-y-4">
        <Heading className="text-2xl font-bold">{t("title")}</Heading>
        <LoadError query={query} />
      </div>
    );
  }
  return <People catalogId={catalogId} heading={Heading} query={query} {...data} />;
}

function LoadError({ query }: { query: ReturnType<typeof usePeople> }) {
  const t = useTranslations("people");
  return (
    <div className="space-y-4">
      <p role="alert">{t("loadError")}</p>
      <Button variant="outline" onClick={() => query.refetch()} disabled={query.isFetching}>
        {t("retry")}
      </Button>
    </div>
  );
}

/** Without accents, because names are often typed that way. */
function searchable(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Fades only when waiting takes long, so that an ordinary save does not blink. */
const WAITS = "transition-opacity aria-disabled:opacity-50 aria-disabled:delay-500";

function People({
  catalogId,
  heading: Heading,
  query: peopleQuery,
  people,
  permissions,
}: Required<PeopleSectionProps> & {
  query: ReturnType<typeof usePeople>;
  people: Person[];
  permissions: PeoplePermissions;
}) {
  const t = useTranslations("people");
  const tRoles = useTranslations("catalogSettings.catalogRoles");
  const locale = useLocale();

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [showAll, setShowAll] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  // The person stays after closing, or the panel would be empty while it fades.
  const [person, setPerson] = useState<Person | null>(null);
  const [isPersonOpen, setIsPersonOpen] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  // What opened a dialog gets the focus back; the button when its row is gone.
  const opener = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement | null>(null);
  const returnFocus = (event: Event) => {
    event.preventDefault();
    (opener.current?.isConnected ? opener.current : addButton.current)?.focus({
      preventScroll: true,
    });
  };
  // The row can also go later, when the list arrives after the change.
  const { isCurrent, isChanging, isError } = peopleQuery;
  useEffect(() => {
    const isLost = document.activeElement === document.body;
    if (isLost && opener.current && !opener.current.isConnected) {
      addButton.current?.focus({ preventScroll: true });
    }
  }, [people, isError]);

  const open = (next: Person) => {
    setResult(null);
    setPerson(next);
    setIsPersonOpen(true);
  };

  const matchesFilter = (person: Person, by: Filter) => {
    if (by === "removed" || by === "waiting") return person.state === by;
    return person.state !== "removed" && (by === "all" || person.role === by);
  };
  const count = (by: Filter) => people.filter((person) => matchesFilter(person, by)).length;

  const filters = (["all", ...CATALOG_ROLES, "waiting", "removed"] as Filter[]).filter(
    (option) => option === "all" || option === filter || count(option) > 0
  );
  const filterLabel = (option: Filter) =>
    option === "all" || option === "waiting" || option === "removed"
      ? t(`filter.${option}`, { count: count(option) })
      : t("filter.role", { role: tRoles(option), count: count(option) });

  const query = searchable(search.trim());
  const found = people
    .filter((person) =>
      query
        ? // A search for somebody who lost access should find them, not come up empty.
          (filter === "all" || matchesFilter(person, filter)) &&
          [person.name, person.email].some((text) => searchable(text ?? "").includes(query))
        : matchesFilter(person, filter)
    )
    .sort((a, b) =>
      (a.name ?? a.email ?? "").localeCompare(b.name ?? b.email ?? "", locale)
    );
  const shown = showAll || query ? found : found.slice(0, FOLDED_LENGTH);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading className="text-2xl font-bold">{t("title")}</Heading>
          <p className="text-muted-foreground">{t("description")}</p>
        </div>
        {permissions.manageableRoles.length > 0 && (
          <Button
            ref={addButton}
            // Not disabled, which would drop the focus that was just returned.
            aria-disabled={!isCurrent}
            className={WAITS}
            onClick={(event) => {
              if (!isCurrent) return;
              opener.current = event.currentTarget;
              setResult(null);
              setIsAdding(true);
            }}
          >
            <Plus className="h-4 w-4" />
            {t("add.open")}
          </Button>
        )}
      </div>

      {isError ? (
        <LoadError query={peopleQuery} />
      ) : (
        <>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label={t("search")}
                placeholder={t("search")}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="px-10"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-muted-foreground hover:text-foreground"
                  aria-label={t("searchClear")}
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <ResponsiveSelect value={filter} onValueChange={(value) => setFilter(value as Filter)}>
              <ResponsiveSelectTrigger
                className="w-full sm:w-64"
                aria-label={`${t("filter.label")}: ${filterLabel(filter)}`}
              >
                {/* On phones "all" counts as nothing chosen and shows the placeholder. */}
                <ResponsiveSelectValue
                  placeholder={filterLabel("all")}
                  displayValue={filterLabel(filter)}
                />
              </ResponsiveSelectTrigger>
              <ResponsiveSelectContent title={t("filter.label")} closeButtonLabel={t("close")}>
                {filters.map((option) => (
                  <ResponsiveSelectItem key={option} value={option}>
                    {filterLabel(option)}
                  </ResponsiveSelectItem>
                ))}
              </ResponsiveSelectContent>
            </ResponsiveSelect>
          </div>

          {shown.length === 0 ? (
            <p className="rounded-md border py-8 text-center text-muted-foreground">{t("noMatch")}</p>
          ) : (
            <ul className="divide-y rounded-md border" data-testid="people-list">
              {shown.map((person) => (
                <li key={person.key}>
                  <button
                    type="button"
                    aria-disabled={!isCurrent}
                    onClick={(event) => {
                      if (!isCurrent) return;
                      opener.current = event.currentTarget;
                      open(person);
                    }}
                    className={cn(
                      "flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left hover:bg-accent focus-visible:bg-accent",
                      WAITS
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <span className="block font-medium">{person.name ?? person.email}</span>
                        {person.name && (
                          <span className="block text-sm text-muted-foreground">{person.email}</span>
                        )}
                      </span>
                      <span className="flex flex-wrap items-center gap-1.5">
                        {person.state !== "active" && (
                          <Badge variant="outline">{t(`state.${person.state}`)}</Badge>
                        )}
                        {person.isBlocked && <Badge variant="outline">{t("state.blocked")}</Badge>}
                        {person.extraPermissions.length > 0 && (
                          <Badge variant="outline">
                            {t("extrasCount", { count: person.extraPermissions.length })}
                          </Badge>
                        )}
                        <Badge variant="secondary">{tRoles(person.role)}</Badge>
                      </span>
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {shown.length < found.length && (
            <Button variant="outline" className="w-full" onClick={() => setShowAll(true)}>
              {t("showAll", { count: found.length })}
            </Button>
          )}
        </>
      )}

      <AddPersonDialog
        catalogId={catalogId}
        people={people}
        isCurrent={isCurrent}
        permissions={permissions}
        open={isAdding}
        onOpenChange={(next) => !isChanging && setIsAdding(next)}
        onCloseAutoFocus={returnFocus}
        onOpenPerson={(person) => {
          setIsAdding(false);
          open(person);
        }}
      />
      {/* A line rather than a toast: on phones a toast covers the page until
          somebody taps it away. It stays in view wherever the list is scrolled.
          With aria-live, a closing panel does not hide it from screen readers. */}
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed inset-x-4 bottom-4 z-40 flex justify-center"
      >
        {result && (
          <p className="flex items-center gap-2 rounded-md bg-foreground px-4 py-2 text-sm text-background shadow-lg [overflow-wrap:anywhere]">
            <Check className="h-4 w-4 shrink-0" />
            {result}
          </p>
        )}
      </div>
      <PersonDialog
        catalogId={catalogId}
        person={person}
        open={isPersonOpen}
        permissions={permissions}
        onClose={() => !isChanging && setIsPersonOpen(false)}
        onCloseAutoFocus={returnFocus}
        onDone={(message) => {
          setIsPersonOpen(false);
          setResult(message);
        }}
      />
    </section>
  );
}
