"use client";

// How far the transcript checks have got, where they wait for somebody and who
// is doing them. Nothing here is stored and nothing here can be changed.

import Link from "next/link";
import { useId, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { ChevronRight, ClipboardCheck, Hourglass, TriangleAlert, type LucideIcon } from "lucide-react";
import { SessionOrdinalBadge } from "@/components/catalog/session-ordinal-badge";
import { formatWhen, SEGMENTS } from "@/components/correction/correction-overview";
import {
  correctionAdminOverviewSchema,
  type CorrectionAdminOverview,
  type OverviewItem,
} from "@/components/correction/correction-types";
import { useLandscapeWorkspace } from "@/components/correction/use-landscape-workspace";
import { PageSection } from "@/components/sprava/page-section";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchJson } from "@/lib/api/fetch-json";
import {
  buildCorrectionPagePath,
  buildCorrectionProgressUrl,
  buildRecordingPagePath,
} from "@/lib/api/recording-urls";
import { formatClock, formatHoursMinutes } from "@/lib/correction/format";
import type { SpanState } from "@/lib/correction/span-state";
import { formatPartialDate } from "@/lib/date-format";
import { getStableAccessData } from "@/lib/query/auth-sensitive";

/** Work nobody has touched for this long is called out. */
export const STALLED_AFTER_DAYS = 14;

const DAY_MS = 86_400_000;

export interface RecordingGroup {
  key: string;
  items: OverviewItem[];
  seconds: Record<SpanState, number>;
  totalSeconds: number;
  lastActivityAt: string | null;
}

function sumSeconds(items: readonly OverviewItem[]) {
  const seconds = { done: 0, needs_second_approval: 0, needs_attention: 0, not_reviewed: 0 };
  for (const { progress, recording } of items) {
    // A recording nobody has started is all still to check.
    if (!progress) seconds.not_reviewed += recording.durationSeconds;
    else for (const { state } of SEGMENTS) seconds[state] += progress.seconds[state];
  }
  const totalSeconds = SEGMENTS.reduce((total, { state }) => total + seconds[state], 0);
  return { seconds, totalSeconds };
}

/**
 * Recordings grouped by the day and place of their event, which is what a
 * gathering with several sessions shares. An event whose day or place is
 * not known, and a recording without an event, stand alone. The newest event comes first.
 */
export function groupRecordings(items: readonly OverviewItem[]): RecordingGroup[] {
  const groups = new Map<string, OverviewItem[]>();
  for (const item of items) {
    const { recording } = item;
    const key =
      recording.eventId === null
        ? `recording:${recording.audioHash}`
        : !recording.dateYear || !recording.dateMonth || !recording.dateDay || !recording.locationName
          ? `event:${recording.eventId}`
          : `${recording.dateYear}-${recording.dateMonth}-${recording.dateDay}|${recording.locationName}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const dateOf = ({ items: [{ recording }] }: RecordingGroup) =>
    (recording.dateYear ?? 0) * 10_000 + (recording.dateMonth ?? 0) * 100 + (recording.dateDay ?? 0);
  return [...groups]
    .map(([key, members]) => ({
      key,
      items: members,
      ...sumSeconds(members),
      // ISO timestamps order as text.
      lastActivityAt: members.flatMap((item) => item.lastActivity?.at ?? []).sort().at(-1) ?? null,
    }))
    .sort((a, b) => dateOf(b) - dateOf(a));
}

/** Checks are prepared for many recordings at once, so one that exists proves no work. */
const isStarted = (group: RecordingGroup) => group.lastActivityAt !== null;
const isFinished = (group: RecordingGroup) =>
  group.items.every((item) => item.work === "done" && item.reader === "current");

const waitingSeconds = (item: OverviewItem) => item.progress?.seconds.needs_second_approval ?? 0;
// Rounded like the ages elsewhere on the page.
const daysSince = (iso: string, now: number) => Math.round((now - new Date(iso).getTime()) / DAY_MS);

/** Recordings with audio waiting for a second person, most audio first. */
export function waitingForSecond(workspaces: readonly OverviewItem[]): OverviewItem[] {
  return workspaces
    .filter((item) => waitingSeconds(item) > 0)
    .sort((a, b) => waitingSeconds(b) - waitingSeconds(a));
}

/** Unfinished recordings nobody has touched for a while, the longest first. */
export function findStalled(workspaces: readonly OverviewItem[], now: number) {
  return workspaces
    .filter((item) => item.work === "in_progress")
    .flatMap((item) =>
      item.lastActivity ? [{ item, days: daysSince(item.lastActivity.at, now), by: item.lastActivity.actorName }] : []
    )
    .filter(({ days }) => days >= STALLED_AFTER_DAYS)
    .sort((a, b) => b.days - a.days);
}

/** Which words describe how much is done. "Start" is something, but under one percent. */
export function describeShare(done: number, total: number): { share: string; percent: number } {
  // Rounding must not call unfinished work finished.
  const percent = done >= total ? 100 : Math.min(99, Math.round((done / total) * 100));
  if (done <= 0) return { share: "none", percent: 0 };
  if (percent === 0) return { share: "start", percent };
  if (percent === 100) return { share: "all", percent };
  const near = (
    [
      ["quarter", 25],
      ["third", 100 / 3],
      ["half", 50],
      ["twoThirds", 200 / 3],
      ["threeQuarters", 75],
    ] as const
  ).find(([, value]) => Math.abs(percent - value) <= 1);
  return { share: near ? near[0] : "percent", percent };
}

/** A part in percent. Rounding hides neither work that is there nor work that is left. */
function formatPercent(part: number, total: number): string {
  if (part <= 0) return "0 %";
  return `${part >= total ? 100 : Math.min(99, Math.max(1, Math.round((part / total) * 100)))} %`;
}

/** Whole hours, or minutes while there is less than one. */
function formatHours(seconds: number): string {
  return seconds >= 3600 ? `${Math.round(seconds / 3600)} h` : formatHoursMinutes(seconds);
}

/** Recordings are named by the place and day of their event. */
function useItemTitle() {
  const tEvents = useTranslations("events.list");
  const locale = useLocale();
  return ({ recording }: OverviewItem): string => {
    if (recording.eventId === null) return recording.title || recording.audioHash.slice(0, 16);
    // The figure spaces only serve columns of dates.
    const date = formatPartialDate(recording.dateYear, recording.dateMonth, recording.dateDay, locale)
      .replaceAll("\u2007", "");
    return `${recording.locationName ?? tEvents("unknownLocation")} ${date}`;
  };
}

/** The check itself, or the recording on a screen where a check cannot be opened. */
function useCheckPath(catalogId: string) {
  const canOpenCheck = useLandscapeWorkspace();
  return (hash: string, spanId?: string) =>
    canOpenCheck ? buildCorrectionPagePath(catalogId, hash, spanId) : buildRecordingPagePath(catalogId, hash);
}

function useNames() {
  const tc = useTranslations("correction");
  return (names: ReadonlyArray<string | null>) =>
    [...new Set(names.map((name) => name ?? tc("unknownActor")))].join(", ");
}

function StateBar({
  seconds,
  label,
  className,
}: {
  seconds: Record<SpanState, number>;
  label: string;
  className: string;
}) {
  return (
    <div role="img" aria-label={label} className={`flex gap-0.5 overflow-hidden rounded ${className}`}>
      {SEGMENTS.filter(({ state }) => seconds[state] > 0).map(({ state, className: color }) => (
        <span key={state} className={`min-w-[3px] basis-0 ${color}`} style={{ flexGrow: seconds[state] }} />
      ))}
    </div>
  );
}

function Summary({ items }: { items: OverviewItem[] }) {
  const t = useTranslations("checkProgress");
  const { seconds, totalSeconds } = sumSeconds(items);
  if (totalSeconds === 0) return <p className="rounded-xl border p-4 sm:p-5">{t("empty")}</p>;
  const [doneHours, totalHours] = [seconds.done, totalSeconds].map((value) => Math.round(value / 3600));
  // In whole hours, unfinished work can look finished. Then the minutes are said too.
  const looksFinished = seconds.done < totalSeconds && doneHours === totalHours;

  return (
    <section
      aria-label={t("title")}
      className="space-y-4 rounded-xl border p-4 sm:p-5"
      data-testid="check-progress-summary"
    >
      <p className="text-lg">
        <strong>{t("share", describeShare(seconds.done, totalSeconds))}</strong>{" "}
        {seconds.done >= 3600 && !looksFinished
          ? t("checkedHours", { done: doneHours, total: totalHours })
          : t("checked", {
              done: formatHoursMinutes(seconds.done),
              total: looksFinished ? formatHoursMinutes(totalSeconds) : formatHours(totalSeconds),
            })}
      </p>
      <StateBar
        seconds={seconds}
        className="h-[18px]"
        label={t("barLabel", {
          done: formatHours(seconds.done),
          second: formatHours(seconds.needs_second_approval),
          disputed: formatHours(seconds.needs_attention),
          left: formatHours(seconds.not_reviewed),
        })}
      />
      <dl className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
        {SEGMENTS.map(({ state, className }) => (
          <div key={state} className="flex gap-2">
            <span className={`mt-2 h-3 w-3 shrink-0 rounded-[3px] ${className}`} aria-hidden />
            <div className="flex min-w-0 flex-col-reverse justify-end">
              <dt className="text-sm text-muted-foreground">{t(`states.${state}`)}</dt>
              <dd className="text-xl font-bold tabular-nums">{formatHours(seconds[state])}</dd>
            </div>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** One thing that waits: what, a line about it, and a button that leads there. */
function WaitingLine({
  icon: Icon,
  title,
  detail,
  href,
  children,
}: {
  icon: LucideIcon;
  title: string;
  detail: string;
  /** Where the button leads; without it the button unfolds the children. */
  href?: string;
  children?: ReactNode;
}) {
  const t = useTranslations("checkProgress.waiting");
  const id = useId();
  const [isOpen, setIsOpen] = useState(false);
  return (
    <li className="py-4 first:pt-0 last:pb-0" data-testid="check-progress-waiting">
      <div className="flex gap-3 sm:items-center">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted">
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2.5 sm:flex-row sm:items-center sm:gap-3.5">
          <div className="min-w-0 sm:flex-1">
            <p id={`${id}-title`} className="font-semibold">{title}</p>
            <p className="text-sm text-muted-foreground">{detail}</p>
          </div>
          {href ? (
            <Button asChild variant="outline" className="h-11">
              <Link href={href} aria-describedby={`${id}-title`}>{t("open")}</Link>
            </Button>
          ) : (
            <Button
              variant="outline"
              className="h-11"
              aria-expanded={isOpen}
              aria-controls={`${id}-list`}
              aria-describedby={`${id}-title`}
              onClick={() => setIsOpen(!isOpen)}
            >
              {t(isOpen ? "hide" : "show")}
            </Button>
          )}
        </div>
      </div>
      {!href && (
        <ul id={`${id}-list`} hidden={!isOpen} className="mt-3 divide-y border-t sm:ml-[3.25rem]">
          {isOpen && children}
        </ul>
      )}
    </li>
  );
}

function WaitingLink({
  href,
  item,
  title,
  detail,
}: {
  href: string;
  item: OverviewItem;
  title: string;
  detail: string;
}) {
  return (
    <li>
      <Link href={href} className="flex min-h-11 items-center gap-3 py-2 hover:bg-accent">
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            {title}
            <SessionOrdinalBadge
              sessionOrdinal={item.recording.sessionOrdinal ?? undefined}
              sessionCount={item.recording.sessionCount ?? undefined}
            />
          </span>
          <span className="block text-sm text-muted-foreground">{detail}</span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
      </Link>
    </li>
  );
}

interface PartProps {
  data: CorrectionAdminOverview;
  /** When the data arrived: the moment every age is measured from. */
  now: number;
}

function Waiting({ data, now }: PartProps) {
  const t = useTranslations("checkProgress.waiting");
  const locale = useLocale();
  const itemTitle = useItemTitle();
  const checkPath = useCheckPath(data.catalogId);
  const joinNames = useNames();

  const second = waitingForSecond(data.workspaces);
  const secondSeconds = second.reduce((total, item) => total + waitingSeconds(item), 0);
  const firstPassBy = (item: OverviewItem) =>
    joinNames(
      (data.contributors[item.workspaceId!] ?? [])
        .filter((person) => person.waitingSeconds > 0)
        .map((person) => person.name)
    );
  const stalled = findStalled(data.workspaces, now);
  // Every dispute is in a live check, and all of those are in the list.
  const itemByHash = new Map(data.workspaces.map((item) => [item.recording.audioHash, item]));
  const disputes = data.disputes.items.map((dispute) => {
    const item = itemByHash.get(dispute.audioHash)!;
    return { ...dispute, item, title: itemTitle(item), when: formatWhen(dispute.since!, locale) };
  });

  if (second.length + disputes.length + stalled.length === 0) return <p>{t("none")}</p>;

  return (
    <ul className="divide-y">
      {second.length > 0 && (
        <WaitingLine
          icon={ClipboardCheck}
          title={t("second", {
            time:
              secondSeconds >= 3600
                ? t("hours", { count: Math.round(secondSeconds / 3600) })
                : formatHoursMinutes(secondSeconds),
          })}
          detail={t("secondMost", { title: itemTitle(second[0]), names: firstPassBy(second[0]) })}
        >
          {second.map((item) => (
            <WaitingLink
              key={item.recording.audioHash}
              href={checkPath(item.recording.audioHash)}
              item={item}
              title={itemTitle(item)}
              detail={t("firstPass", {
                time: formatHoursMinutes(waitingSeconds(item)),
                names: firstPassBy(item),
              })}
            />
          ))}
        </WaitingLine>
      )}
      {disputes.length > 0 && (
        <WaitingLine
          icon={TriangleAlert}
          title={t("disputes", { count: data.disputes.total })}
          detail={t("disputesOldest", { when: disputes[0].when, title: disputes[0].title })}
        >
          {disputes.map(({ spanId, item, title, startSeconds, objectorNames, when }) => (
            <WaitingLink
              key={spanId}
              href={checkPath(item.recording.audioHash, spanId)}
              item={item}
              title={`${title}, ${formatClock(startSeconds)}`}
              detail={t("objection", { names: joinNames(objectorNames), when })}
            />
          ))}
          {data.disputes.total > disputes.length && (
            <li className="py-3 text-sm text-muted-foreground">
              {t("more", { count: data.disputes.total - disputes.length })}
            </li>
          )}
        </WaitingLine>
      )}
      {stalled.length === 1 && (
        <WaitingLine
          icon={Hourglass}
          title={t("stalledOne", { title: itemTitle(stalled[0].item), days: stalled[0].days })}
          detail={t("lastWork", { name: joinNames([stalled[0].by]) })}
          href={checkPath(stalled[0].item.recording.audioHash)}
        />
      )}
      {stalled.length > 1 && (
        <WaitingLine
          icon={Hourglass}
          title={t("stalled", { count: stalled.length, days: STALLED_AFTER_DAYS })}
          detail={t("stalledLongest", { title: itemTitle(stalled[0].item), days: stalled[0].days })}
        >
          {stalled.map(({ item, days, by }) => (
            <WaitingLink
              key={item.recording.audioHash}
              href={checkPath(item.recording.audioHash)}
              item={item}
              title={itemTitle(item)}
              detail={`${t("days", { days })} · ${t("lastWork", { name: joinNames([by]) })}`}
            />
          ))}
        </WaitingLine>
      )}
    </ul>
  );
}

// On a phone each row of a table becomes a small block of its own.
const TABLE = "block w-full sm:table sm:table-fixed";
const BODY = "block sm:table-row-group";
const ROW =
  "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 border-t py-3 first:border-t-0 first:pt-0 last:pb-0 sm:table-row sm:first:border-t";
const HEAD = "pb-2 pr-6 text-left text-sm font-medium text-muted-foreground last:pr-0";
const CELL = "sm:py-3 sm:pr-6 sm:last:pr-0";

function Events({ groups }: { groups: Array<{ group: RecordingGroup; names: string }> }) {
  const t = useTranslations("checkProgress");
  const locale = useLocale();
  const itemTitle = useItemTitle();

  return (
    <table className={TABLE}>
      <thead className="hidden sm:table-header-group">
        <tr>
          <th scope="col" className={`w-[27%] ${HEAD}`}>{t("events.event")}</th>
          <th scope="col" className={`w-[31%] ${HEAD}`}>{t("events.progress")}</th>
          <th scope="col" className={`w-[17%] ${HEAD} text-right`}>{t("events.left")}</th>
          <th scope="col" className={HEAD}>{t("events.who")}</th>
        </tr>
      </thead>
      <tbody className={BODY}>
        {groups.map(({ group, names }) => {
          const { seconds, totalSeconds, lastActivityAt } = group;
          const percent = (state: SpanState) => formatPercent(seconds[state], totalSeconds);
          // What is left to read; after that, what the event still waits for.
          const left = formatHoursMinutes(Math.max(60, seconds.not_reviewed));
          const waitsFor = (["needs_second_approval", "needs_attention", "done"] as const).find(
            (state) => seconds[state] > 0
          );
          return (
            <tr key={group.key} className={ROW} data-testid="check-progress-event">
              <th scope="row" className={`${CELL} text-left font-semibold`}>
                {itemTitle(group.items[0])}
                <span className="hidden text-sm font-normal text-muted-foreground sm:block">
                  {formatHoursMinutes(totalSeconds)}
                </span>
              </th>
              <td className={`${CELL} col-span-2 row-start-2`}>
                <StateBar
                  seconds={seconds}
                  className="h-2.5"
                  label={t("barLabel", {
                    done: percent("done"),
                    second: percent("needs_second_approval"),
                    disputed: percent("needs_attention"),
                    left: percent("not_reviewed"),
                  })}
                />
              </td>
              <td className={`${CELL} col-start-2 row-start-1 text-right text-sm sm:text-base`}>
                {seconds.not_reviewed > 0 ? (
                  <>
                    <span className="sm:hidden">{t("events.leftTime", { time: left })}</span>
                    <span className="hidden sm:inline">{left}</span>
                  </>
                ) : (
                  waitsFor && t(`states.${waitsFor}`)
                )}
              </td>
              <td className={`${CELL} col-span-2 text-sm text-muted-foreground sm:text-base sm:text-foreground`}>
                <span className="sm:block">{names}</span>
                {lastActivityAt && (
                  <>
                    <span className="sm:hidden"> · </span>
                    <span className="text-sm text-muted-foreground sm:block">
                      {formatWhen(lastActivityAt, locale)}
                    </span>
                  </>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function People({ data }: { data: CorrectionAdminOverview }) {
  const t = useTranslations("checkProgress.people");
  const locale = useLocale();
  const itemTitle = useItemTitle();
  const joinNames = useNames();
  const itemByHash = new Map(
    [...data.workspaces, ...data.notStarted].map((item) => [item.recording.audioHash, item])
  );

  return (
    <table className={TABLE}>
      <thead className="hidden sm:table-header-group">
        <tr>
          <th scope="col" className={`w-[30%] ${HEAD}`}>{t("person")}</th>
          <th scope="col" className={HEAD}>{t("last")}</th>
          <th scope="col" className={`w-[20%] ${HEAD} text-right`}>{t("days30")}</th>
        </tr>
      </thead>
      <tbody className={BODY}>
        {data.people.map((person, index) => {
          // Missing when the last work was on a recording that is no longer its event's main one.
          const last = itemByHash.get(person.lastAudioHash);
          return (
            // People carry no id here; the list is fixed per response.
            <tr key={index} className={ROW} data-testid="check-progress-person">
              <th scope="row" className={`${CELL} text-left font-semibold [overflow-wrap:anywhere]`}>
                {joinNames([person.name])}
              </th>
              <td className={`${CELL} col-start-1 row-start-2 text-sm text-muted-foreground sm:text-base sm:text-foreground`}>
                {last && `${itemTitle(last)} · `}
                {formatWhen(person.lastActivityAt, locale)}
              </td>
              <td className={`${CELL} col-start-2 row-span-2 row-start-1 self-center text-right font-semibold tabular-nums sm:font-normal`}>
                {formatHoursMinutes(person.approvedSeconds30d)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Progress({ data, now }: PartProps) {
  const t = useTranslations("checkProgress");
  const joinNames = useNames();
  const all = useMemo(() => [...data.workspaces, ...data.notStarted], [data]);
  const groups = useMemo(() => groupRecordings(all), [all]);
  const started = groups.filter(isStarted);
  const notStarted = groups.length - started.length;
  const underWay = started
    .filter((group) => !isFinished(group))
    .map((group) => ({
      group,
      names: joinNames(
        group.items
          .flatMap((item) => (item.workspaceId ? (data.contributors[item.workspaceId] ?? []) : []))
          .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
          .map((person) => person.name)
      ),
    }));

  return (
    <>
      <Summary items={all} />
      <PageSection title={t("waiting.title")}>
        <Waiting data={data} now={now} />
      </PageSection>
      <PageSection title={t("events.title")}>
        {underWay.length === 0 ? <p>{t("events.none")}</p> : <Events groups={underWay} />}
        {notStarted > 0 && (
          <p className="text-muted-foreground">{t("events.notStarted", { count: notStarted })}</p>
        )}
      </PageSection>
      <PageSection title={t("people.title")} description={t("people.description")}>
        {data.people.length === 0 ? <p>{t("people.none")}</p> : <People data={data} />}
      </PageSection>
    </>
  );
}

export function CheckProgress({ catalogId }: { catalogId: string }) {
  const t = useTranslations("checkProgress");
  const query = useQuery<CorrectionAdminOverview>({
    queryKey: ["check-progress", catalogId],
    queryFn: () =>
      fetchJson<CorrectionAdminOverview>(buildCorrectionProgressUrl(catalogId), {
        schema: correctionAdminOverviewSchema,
      }),
  });
  const data = getStableAccessData(query);

  return (
    <div className="max-w-5xl space-y-8">
      <div>
        <h1 className="text-2xl font-bold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>
      {data ? (
        <Progress data={data} now={query.dataUpdatedAt} />
      ) : query.isPending ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <div className="space-y-4">
          <p role="alert">{t("loadError")}</p>
          <Button variant="outline" className="h-11" onClick={() => query.refetch()} disabled={query.isFetching}>
            {t("retry")}
          </Button>
        </div>
      )}
    </div>
  );
}
