import { isToday, isYesterday } from "date-fns";
import { useLocale, useTranslations } from "next-intl";
import { formatLocalDate } from "@/lib/date-format";

/** Days and times the way people say them, in the time zone of the reader. */
export function useWhen() {
  const t = useTranslations("operations.when");
  const locale = useLocale();
  const time = (at: string) => formatLocalDate(at, locale, "H:mm");
  const shortDate = (at: string) => formatLocalDate(at, locale, locale === "cs" ? "d. M." : "MMM d");
  return {
    time,
    shortDate,
    day: (at: string) =>
      isToday(at) ? t("today") : isYesterday(at) ? t("yesterday") : formatLocalDate(at, locale),
    /** For something of the last 30 days, where the year goes without saying. */
    last: (at: string) =>
      isToday(at)
        ? `${t("today")} ${time(at)}`
        : isYesterday(at)
          ? t("yesterday")
          : shortDate(at),
  };
}
