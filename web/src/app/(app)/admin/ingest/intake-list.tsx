"use client";

import { useId, type ReactNode } from "react";
import Link from "next/link";
import type { Query, UseQueryResult } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatLocalDate, formatRecordingDate } from "@/lib/date-format";
import {
  isActiveIntakeStatus,
  type RecordingIntakeDto,
  type RecordingIntakeStatus,
} from "@/lib/ingest/types";
import { cn, formatBytes } from "@/lib/utils";
import { IntakeStatus } from "./intake-status";

const ACTIVE_POLL_INTERVAL_MS = 5000;

/** Large enough to tap on a phone. */
export const ROW_BUTTON = "max-md:h-11";

interface IntakeListData<T> {
  intakes: T[];
}

/** For `refetchInterval`: asks again only while the worker is on something. */
export function refetchWhileActive<T extends { status: RecordingIntakeStatus }>(
  query: Query<IntakeListData<T>>
) {
  return query.state.data?.intakes.some((intake) => isActiveIntakeStatus(intake.status))
    ? ACTIVE_POLL_INTERVAL_MS
    : false;
}

/** The uploaded files. A list that did not load says so and never looks empty. */
export function IntakeList<T>({
  query,
  children,
}: {
  query: UseQueryResult<IntakeListData<T>>;
  children: (intake: T, connectionLost: boolean) => ReactNode;
}) {
  const t = useTranslations("admin.ingest.jobs");
  const id = useId();
  const intakes = query.data?.intakes;
  // The last request failed, or is waiting for the browser to come back online;
  // the list shown is the last one that loaded.
  const connectionLost = query.isError || query.isPaused;

  return (
    <section aria-labelledby={id} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id={id} className="text-lg font-bold">{t("title")}</h2>
          <p className="text-sm text-muted-foreground">{t("description")}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          className={ROW_BUTTON}
          onClick={() => query.refetch()}
          disabled={query.isFetching}
        >
          <RefreshCw className={cn(query.isFetching && "animate-spin")} />
          {t("refresh")}
        </Button>
      </div>
      {connectionLost && (
        <p role="alert" className="text-sm text-destructive" data-testid="ingest-refresh-error">
          {intakes ? t("refreshError") : t("loadError")}
        </p>
      )}
      {intakes?.length === 0 && <p className="text-sm text-muted-foreground">{t("empty")}</p>}
      {intakes && intakes.length > 0 && (
        <ul className="divide-y rounded-xl border">
          {intakes.map((intake) => children(intake, connectionLost))}
        </ul>
      )}
      {!intakes && !connectionLost && <Skeleton className="h-24 w-full" />}
    </section>
  );
}

type ListedIntake = Pick<
  RecordingIntakeDto,
  "originalFilename" | "sizeBytes" | "status" | "createdAt" | "audioHash"
> &
  Partial<RecordingIntakeDto>;

/** One uploaded file: what it is, its state and result, and what can be done with it. */
export function IntakeRow({
  catalogId,
  intake,
  uploader,
  connectionLost,
  error,
  children,
}: {
  catalogId: string;
  intake: ListedIntake;
  uploader: string | null | undefined;
  connectionLost: boolean;
  error: ReactNode;
  /** Further buttons. */
  children?: ReactNode;
}) {
  const t = useTranslations("admin.ingest.jobs");
  const locale = useLocale();
  const { audioHash, eventId, status } = intake;
  const recordedOn = formatRecordingDate(intake.dateYear, intake.dateMonth, intake.dateDay, locale);

  return (
    <li
      className="flex flex-col gap-3 p-4 md:flex-row md:gap-6"
      data-testid="ingest-intake-row"
    >
      <div className="min-w-0 flex-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
        <p className="text-base font-medium text-foreground">{intake.originalFilename}</p>
        {intake.locationName && recordedOn && (
          <p data-testid="ingest-intake-event">
            {intake.locationName} · {recordedOn}
          </p>
        )}
        {intake.recorderName && (
          <p data-testid="ingest-intake-recorder">{t("recordedBy", { name: intake.recorderName })}</p>
        )}
        {uploader && <p>{t("uploadedBy", { name: uploader })}</p>}
        <p>
          {[formatLocalDate(intake.createdAt, locale, "PPp"), formatBytes(intake.sizeBytes)]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
      <div className="min-w-0 space-y-2 md:w-80">
        <IntakeStatus intake={intake} connectionLost={connectionLost} />
        {error && (
          <div className="text-sm text-destructive [overflow-wrap:anywhere]">{error}</div>
        )}
        <div className="flex flex-wrap gap-2 empty:hidden">
          {audioHash && (status === "SUCCEEDED" || status === "REJECTED") && (
            <Button asChild size="sm" variant="outline" className={ROW_BUTTON}>
              <Link href={`/catalog/${catalogId}/recording/${audioHash}`}>{t("openRecording")}</Link>
            </Button>
          )}
          {eventId != null && status === "SUCCEEDED" && (
            <Button asChild size="sm" variant="outline" className={ROW_BUTTON}>
              <Link href={`/catalog/${catalogId}/event/${eventId}`} data-testid="ingest-event-link">
                {t("openEvent")}
              </Link>
            </Button>
          )}
          {children}
        </div>
      </div>
    </li>
  );
}
