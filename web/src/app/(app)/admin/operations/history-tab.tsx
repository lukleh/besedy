"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronRight, Search } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ResponsiveSelect,
  ResponsiveSelectContent,
  ResponsiveSelectItem,
  ResponsiveSelectTrigger,
  ResponsiveSelectValue,
} from "@/components/ui/responsive-select";
import type { AuditAction, CatalogRole } from "@/generated/prisma/enums";
import { useDebounce } from "@/hooks/use-debounce";
import { fetchJson } from "@/lib/api/fetch-json";
import type { HistoryEntry } from "@/lib/audit/history";
import { formatHistoryPlace } from "@/lib/audit/history-place";
import { TabEmpty, TabError, TabLoading } from "./tab-state";
import { useWhen } from "./use-when";

const SHOW = ["changes", "everything", "listening"] as const;
type Show = (typeof SHOW)[number];

export function HistoryTab() {
  const t = useTranslations("operations.history");
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Show>("changes");

  return (
    <>
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label={t("search")}
            placeholder={t("search")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="h-11 pl-10"
          />
        </div>
        <ResponsiveSelect value={show} onValueChange={(value) => setShow(value as Show)}>
          <ResponsiveSelectTrigger
            className="h-11 w-full data-[size=default]:h-11 sm:w-72"
            aria-label={`${t("show.label")}: ${t(`show.${show}`)}`}
          >
            <ResponsiveSelectValue displayValue={t(`show.${show}`)} />
          </ResponsiveSelectTrigger>
          <ResponsiveSelectContent title={t("show.label")} closeButtonLabel={t("show.close")}>
            {SHOW.map((option) => (
              <ResponsiveSelectItem key={option} value={option}>
                {t(`show.${option}`)}
              </ResponsiveSelectItem>
            ))}
          </ResponsiveSelectContent>
        </ResponsiveSelect>
      </div>
      <History search={useDebounce(search.trim(), 300)} show={show} />
    </>
  );
}

function History({ search, show }: { search: string; show: Show }) {
  const t = useTranslations("operations.history");
  const when = useWhen();
  const query = useInfiniteQuery({
    queryKey: ["admin-history", show, search],
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams();
      if (show === "everything") params.set("all", "1");
      if (show === "listening") params.set("action", "AUDIO_STREAMED" satisfies AuditAction);
      if (search) params.set("q", search);
      if (pageParam) params.set("before", pageParam);
      return fetchJson<{ logs: HistoryEntry[]; hasMore: boolean }>(`/api/admin/audit?${params}`, { signal });
    },
    initialPageParam: "",
    getNextPageParam: ({ logs, hasMore }) => (hasMore ? logs.at(-1)?.id : undefined),
  });

  if (query.isPending) return <TabLoading />;
  if (!query.data) return <TabError onRetry={() => query.refetch()} isRetrying={query.isFetching} />;

  const entries = query.data.pages.flatMap(({ logs }) => logs);
  if (entries.length === 0) return <TabEmpty text={t(search ? "noMatch" : "empty")} />;

  return (
    <>
      {groupInOrder(entries, ({ createdAt }) => when.day(createdAt)).map((day) => (
        <section key={day[0].id} className="space-y-2">
          <h2 className="font-bold first-letter:uppercase">{when.day(day[0].createdAt)}</h2>
          <ul className="divide-y rounded-xl border">
            {groupInOrder(day, coversOf).map((group) => (
              <li key={group[0].id}>
                {group.length > 1 ? <Covers entries={group} /> : <Entry entry={group[0]} />}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {query.isFetchNextPageError ? (
        <TabError onRetry={() => query.fetchNextPage()} isRetrying={query.isFetching} />
      ) : (
        query.hasNextPage && (
          <Button
            variant="outline"
            className="h-11"
            onClick={() => query.fetchNextPage()}
            disabled={query.isFetchingNextPage}
          >
            {t("older")}
          </Button>
        )
      )}
    </>
  );
}

/** Neighbours with the same key come together; the order stays. */
function groupInOrder(entries: HistoryEntry[], keyOf: (entry: HistoryEntry) => string): HistoryEntry[][] {
  const groups: HistoryEntry[][] = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (last && keyOf(last[0]) === keyOf(entry)) last.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

/** Covers are uploaded by the dozen, so one person's stand on one row. */
function coversOf({ action, userId, id }: HistoryEntry): string {
  return action === "EVENT_ARTWORK_CREATED" ? `covers ${userId}` : id;
}

function Covers({ entries }: { entries: HistoryEntry[] }) {
  const t = useTranslations("operations.history");
  const when = useWhen();
  const from = when.time(entries.at(-1)!.createdAt);
  const to = when.time(entries[0].createdAt);
  return (
    <details className="group">
      <summary className="cursor-pointer list-none hover:bg-accent [&::-webkit-details-marker]:hidden">
        <Row
          time={from}
          what={<Who entry={entries[0]}>{t("covers", { count: entries.length })}</Who>}
          about={from === to ? "" : t("range", { from, to })}
          chevronClassName="group-open:rotate-90"
        />
      </summary>
      <ul className="divide-y border-t bg-muted/40">
        {entries.map((entry) => (
          <li key={entry.id}>
            <Entry entry={entry} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function Entry({ entry }: { entry: HistoryEntry }) {
  const t = useTranslations("operations.history");
  const when = useWhen();
  const about = useAbout(entry);
  const isRefused = entry.action === "LOGIN_FAILED";
  return (
    <Link href={`/admin/audit/${entry.id}`} className="block hover:bg-accent">
      <Row
        time={when.time(entry.createdAt)}
        what={
          isRefused ? (
            <>
              <strong>{t("refused")}</strong> {entry.subject.person}
            </>
          ) : (
            <Who entry={entry}>{t(`actions.${actionKey(entry)}`)}</Who>
          )
        }
        about={about}
      />
    </Link>
  );
}

function Row({
  time,
  what,
  about,
  chevronClassName = "",
}: {
  time: string;
  what: ReactNode;
  about: string;
  chevronClassName?: string;
}) {
  return (
    <span className="flex items-start gap-3 px-4 py-3 sm:items-center">
      <span className="w-12 shrink-0 text-sm leading-6 tabular-nums text-muted-foreground">{time}</span>
      <span className="flex min-w-0 flex-1 flex-col [overflow-wrap:anywhere] sm:flex-row sm:items-center sm:gap-3">
        <span className="sm:flex-1">{what}</span>
        <span className="text-sm text-muted-foreground sm:flex-1 sm:text-base">{about}</span>
      </span>
      <ChevronRight
        className={`mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform sm:mt-0 ${chevronClassName}`}
      />
    </span>
  );
}

function Who({ entry, children }: { entry: HistoryEntry; children: ReactNode }) {
  const t = useTranslations("operations");
  const who = entry.user
    ? (entry.user.name ?? entry.user.email)
    : t(entry.actor.kind === "user" ? "deletedAccount" : `history.${entry.actor.kind}`);
  return (
    <>
      <strong>{who}</strong> · {children}
    </>
  );
}

/** The recorded action, or a more exact name where one action covers several. */
function actionKey({ action, resource, details }: HistoryEntry) {
  if (action === "CATALOG_ACCESS_GRANTED" && details?.restored) return "accessRestored";
  if (action.endsWith("_UPDATED") && isRoleChange(details)) return "roleChanged";
  if (resource === "catalog_publication") return details?.isPublished ? "recordingPublished" : "recordingHidden";
  return action as AuditAction;
}

function isRoleChange(details: HistoryEntry["details"]): boolean {
  return !!details?.previousRole && !!details.newRole && details.previousRole !== details.newRole;
}

/** Whom or what it was about, in one line. */
function useAbout({ action, subject, details }: HistoryEntry): string {
  const t = useTranslations("operations.history");
  const tOperations = useTranslations("operations");
  const tRoles = useTranslations("catalogSettings.catalogRoles");
  const locale = useLocale();

  if (action === "LOGIN_FAILED") {
    return t(details?.reason === "email_not_verified" ? "emailNotVerified" : "notInvited");
  }
  // An old entry can name a role that no longer exists.
  const role = (value: unknown) =>
    tRoles.has(value as CatalogRole) ? tRoles(value as CatalogRole) : String(value);
  const isAdding = action === "CATALOG_ACCESS_GRANTED" || action === "PENDING_CATALOG_GRANT_CREATED";
  const failed = subject.uploadFailed || (action === "TRANSCRIPT_PUBLISHED" && details?.status === "FAILED");
  return [
    subject.isDeletedPerson && tOperations("deletedAccount"),
    subject.person ?? (subject.place ? formatHistoryPlace(subject.place, locale) : subject.text),
    isRoleChange(details) && `${role(details?.previousRole)} → ${role(details?.newRole)}`,
    isAdding && details?.role && role(details.role),
    failed && t("failed"),
  ]
    .filter(Boolean)
    .join(" · ");
}
