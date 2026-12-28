import { formatLocalDate, formatPartialDate } from "@/lib/date-format";

/** Where and when an event took place, which is how people here call it. */
export interface HistoryPlace {
  name: string | null;
  year: number | null;
  month: number | null;
  day: number | null;
}

/** For example "Praha 12. 10. 2026". */
export function formatHistoryPlace({ name, year, month, day }: HistoryPlace, locale: string): string {
  const date =
    year && month && day
      ? formatLocalDate(new Date(year, month - 1, day), locale)
      : formatPartialDate(year, month, day, locale);
  return [name, date].filter(Boolean).join(" ");
}
