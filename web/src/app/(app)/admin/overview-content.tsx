"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertTriangle,
  CheckCircle2,
  CircleAlert,
  FileAudio,
  FileText,
  Loader2,
  RefreshCw,
  Upload,
  UserX,
  type LucideIcon,
} from "lucide-react";
import { AddPersonDialog } from "@/components/people/add-person-dialog";
import { usePeople, type Viewer } from "@/components/people/people-data";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/lib/api/fetch-json";
import { formatDayAndTime, formatPartialDate } from "@/lib/date-format";
import { AUTH_SENSITIVE_QUERY_OPTIONS } from "@/lib/query/auth-sensitive";
import { spravaOverviewSchema, type SpravaOverview, type Todo } from "@/lib/sprava-overview-types";
import { cn } from "@/lib/utils";
import { WeeklyListeners } from "./weekly-listeners";

export function OverviewContent({ catalogId, viewer }: { catalogId: string; viewer: Viewer }) {
  const t = useTranslations("overview");
  const locale = useLocale();
  const query = useQuery({
    queryKey: ["sprava-overview", catalogId],
    queryFn: () =>
      fetchJson<SpravaOverview>(`/api/catalogs/${catalogId}/sprava-overview`, {
        schema: spravaOverviewSchema,
      }),
    ...AUTH_SENSITIVE_QUERY_OPTIONS,
  });

  // An older answer must not pass for the current state, so an error replaces
  // it, also offline, where the browser does not even try.
  const isUnknown = query.isError || query.fetchStatus === "paused";
  const data = isUnknown ? undefined : query.data;

  return (
    <div className="max-w-4xl space-y-8">
      <h1 className="text-2xl font-bold">{t("title")}</h1>
      <section aria-labelledby="todo-title" className="space-y-3">
        <h2 id="todo-title" className="text-lg font-bold">{t("todo.title")}</h2>
        {isUnknown ? (
          <div role="alert" className="space-y-4 rounded-xl border p-4 sm:p-5">
            <div className="flex gap-3">
              <CircleAlert className="h-6 w-6 shrink-0 text-destructive" />
              <div>
                <p className="font-semibold">{t("error.title")}</p>
                <p className="text-sm text-muted-foreground">{t("error.description")}</p>
              </div>
            </div>
            <Button onClick={() => query.refetch()} disabled={query.isFetching}>
              {query.isFetching && <Loader2 className="h-4 w-4 animate-spin" />}
              {t("error.retry")}
            </Button>
          </div>
        ) : !data ? (
          <div className="flex justify-center rounded-xl border p-8">
            <Loader2 aria-label={t("loading")} className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : data.todo.length === 0 ? (
          <div className="flex items-center gap-3 rounded-xl border p-4 sm:p-5">
            <CheckCircle2 className="h-6 w-6 shrink-0 text-green-700 dark:text-green-400" />
            <div>
              <p className="font-semibold">{t("nothing.title")}</p>
              <p className="text-sm text-muted-foreground">
                {t("nothing.checked", { at: formatDayAndTime(new Date(query.dataUpdatedAt), locale) })}
              </p>
            </div>
          </div>
        ) : (
          <TodoList catalogId={catalogId} viewer={viewer} todo={data.todo} />
        )}
      </section>
      {data && <WeeklyListeners weeks={data.listeners} />}
    </div>
  );
}

function TodoList({ catalogId, viewer, todo }: { catalogId: string; viewer: Viewer; todo: Todo[] }) {
  const t = useTranslations("overview.todo");
  const locale = useLocale();
  const [adding, setAdding] = useState<string | null>(null);

  const place = (item: { locationName: string | null; dateYear: number | null; dateMonth: number | null; dateDay: number | null }) =>
    [item.locationName, formatPartialDate(item.dateYear, item.dateMonth, item.dateDay, locale)]
      .filter(Boolean)
      .join(" ");
  const when = (at: string) => formatDayAndTime(new Date(at), locale);
  const link = (href: string, label: string) => (
    <Button variant="outline" asChild>
      <Link href={href}>{label}</Link>
    </Button>
  );

  const rows = todo.map((item) => {
    switch (item.kind) {
      case "failedUploads":
        return (
          <Row
            key={item.kind}
            icon={Upload}
            isProblem
            title={t("failedUploads", { count: item.count })}
            detail={`${place(item.newest) || item.newest.filename} · ${when(item.newest.at)}`}
            action={link("/admin/ingest", t("openUploads"))}
          />
        );
      case "failedSync":
        return (
          <Row
            key={item.kind}
            icon={RefreshCw}
            isProblem
            title={t("failedSync")}
            detail={item.lastSuccessAt ? t("lastSync", { at: when(item.lastSuccessAt) }) : t("neverSynced")}
            action={link("/admin/catalog", t("openCatalog"))}
          />
        );
      case "readyTranscripts":
        return (
          <Row
            key={item.kind}
            icon={FileText}
            title={t("readyTranscripts", { count: item.count })}
            detail={[
              ...item.first.map(place).filter(Boolean),
              ...(item.count > item.first.length ? [t("more", { count: item.count - item.first.length })] : []),
            ].join(", ")}
            action={link(`/catalog/${catalogId}/correction?tab=to_publish`, t("openTranscripts"))}
          />
        );
      case "unassignedRecordings":
        return (
          <Row
            key={item.kind}
            icon={FileAudio}
            title={t("unassignedRecordings", { count: item.count })}
            detail={t("unassignedDetail")}
            action={link(`/catalog/${catalogId}/events/unassigned`, t("assign"))}
          />
        );
      case "refusedSignIn":
        return (
          <Row
            key={item.email}
            icon={UserX}
            title={t("refusedSignIn")}
            detail={`${item.email} · ${when(item.at)}`}
            action={
              <Button variant="outline" onClick={() => setAdding(item.email)}>
                {t("addPerson")}
              </Button>
            }
          />
        );
      case "appErrors":
        return (
          <Row
            key={item.kind}
            icon={AlertTriangle}
            title={t("appErrors", { count: item.people })}
            detail={`${item.message} · ${when(item.at)}`}
            action={link("/admin/operations?tab=errors", t("openErrors"))}
          />
        );
    }
  });

  return (
    <>
      <ul className="divide-y rounded-xl border" data-testid="overview-todo">{rows}</ul>
      {adding && <AddRefusedPerson viewer={viewer} catalogId={catalogId} email={adding} onClose={() => setAdding(null)} />}
    </>
  );
}

interface RowProps {
  icon: LucideIcon;
  isProblem?: boolean;
  title: string;
  detail: string;
  action: ReactNode;
}

function Row({ icon: Icon, isProblem, title, detail, action }: RowProps) {
  return (
    <li className="flex gap-3 px-4 py-3.5">
      <span
        className={cn(
          "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted",
          isProblem && "text-destructive"
        )}
      >
        <Icon className="h-5 w-5" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2.5 sm:flex-row sm:items-center">
        <div className="min-w-0 max-w-full flex-1">
          <p className="font-semibold">{title}</p>
          <p className="line-clamp-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">{detail}</p>
        </div>
        {action}
      </div>
    </li>
  );
}

/** Adds a person right here, with the address they tried to sign in with. */
function AddRefusedPerson({
  catalogId,
  viewer,
  email,
  onClose,
}: {
  catalogId: string;
  viewer: Viewer;
  email: string;
  onClose: () => void;
}) {
  const t = useTranslations("overview.todo");
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data, isError, isFetching, isCurrent, refetch } = usePeople(catalogId, viewer);
  const close = () => {
    onClose();
    // Somebody who was added no longer waits here.
    queryClient.invalidateQueries({ queryKey: ["sprava-overview", catalogId] });
  };

  if (!data) {
    if (!isError) return null;
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
        <p className="text-destructive">{t("peopleError")}</p>
        <Button variant="outline" onClick={() => refetch()} disabled={isFetching}>
          {t("retry")}
        </Button>
      </div>
    );
  }
  return (
    <AddPersonDialog
      open
      onOpenChange={(open) => !open && close()}
      catalogId={catalogId}
      people={data.people}
      permissions={data.permissions}
      isCurrent={isCurrent}
      initialEmail={email}
      onOpenPerson={() => router.push("/admin/people")}
    />
  );
}
