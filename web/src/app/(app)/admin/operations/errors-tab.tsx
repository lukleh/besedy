"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { fetchJson } from "@/lib/api/fetch-json";
import type { ClientError, ClientErrors } from "@/lib/client-errors";
import { cn } from "@/lib/utils";
import { TabEmpty, TabError, TabLoading } from "./tab-state";
import { useWhen } from "./use-when";

const PAGES = [
  [/^\/catalog\/[^/]+\/event\//, "event"],
  [/^\/catalog\/[^/]+\/recording\//, "recording"],
  [/^\/catalog(\/|$)/, "catalog"],
  [/^\/admin(\/|$)/, "sprava"],
  [/^\/auth\//, "signIn"],
] as const;

export function ErrorsTab() {
  const t = useTranslations("operations.errors");
  return (
    <>
      <p className="text-muted-foreground">{t("description")}</p>
      <Errors />
    </>
  );
}

function Errors() {
  const t = useTranslations("operations.errors");
  const query = useQuery({
    queryKey: ["admin-client-errors"],
    queryFn: () => fetchJson<ClientErrors>("/api/admin/client-errors"),
  });

  if (query.isPending) return <TabLoading />;
  if (query.isError) return <TabError onRetry={() => query.refetch()} isRetrying={query.isFetching} />;
  const { errors, hasMore } = query.data;
  if (errors.length === 0) return <TabEmpty text={t("empty")} />;

  return (
    <>
      {hasMore && <p className="text-muted-foreground">{t("newestOnly", { count: errors.length })}</p>}
      <div className="rounded-xl border">
        {/* For the eye: the rows are buttons, and each value says itself what it is. */}
        <div aria-hidden className="hidden gap-3 border-b px-4 py-3 text-sm font-medium text-muted-foreground sm:flex">
          <span className="flex-1">{t("columns.what")}</span>
          <span className="w-32">{t("columns.people")}</span>
          <span className="w-16 text-right">{t("columns.times")}</span>
          <span className="w-28 pl-3">{t("columns.last")}</span>
          <span className="w-4" />
        </div>
        <ul className="divide-y">
          {errors.map((error) => (
            <ErrorRow key={`${error.digest} ${error.message}`} error={error} />
          ))}
        </ul>
      </div>
    </>
  );
}

function ErrorRow({ error }: { error: ClientError }) {
  const t = useTranslations("operations.errors");
  const when = useWhen();
  const id = useId();
  const [isOpen, setIsOpen] = useState(false);

  const { path } = error;
  const page = path && PAGES.find(([pattern]) => pattern.test(path));
  const people = t("people", { count: error.people });
  const times = t("times", { count: error.times });
  const last = when.last(error.lastAt);

  return (
    <li>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={id}
        onClick={() => setIsOpen(!isOpen)}
        className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent"
      >
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className={cn("block font-semibold", !isOpen && "line-clamp-3")}>{error.message}</span>
          <span className="block text-sm text-muted-foreground">
            {[
              page ? t(`pages.${page[1]}`) : path,
              error.versionFrom && t("version", { date: when.shortDate(error.versionFrom) }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <span className="block text-sm text-muted-foreground sm:hidden">
            {people}, {times} · {last}
          </span>
        </span>
        <span className="hidden w-32 shrink-0 sm:block">{people}</span>
        <span className="hidden w-16 shrink-0 text-right sm:block">{times}</span>
        <span className="hidden w-28 shrink-0 pl-3 sm:block">{last}</span>
        <ChevronRight
          className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90")}
        />
      </button>
      <div id={id} hidden={!isOpen} className="space-y-3 border-t bg-muted/40 p-4 text-sm">
        {path && <p className="[overflow-wrap:anywhere]">{t("where", { path })}</p>}
        {error.stack ? (
          <pre className="whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">{error.stack}</pre>
        ) : (
          <p className="text-muted-foreground">{t("noStack")}</p>
        )}
      </div>
    </li>
  );
}
