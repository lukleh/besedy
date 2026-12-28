"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import type { SpravaOverview } from "@/lib/sprava-overview-types";
import { cn } from "@/lib/utils";

const BAR_AREA_PX = 140;

export function WeeklyListeners({ weeks }: { weeks: SpravaOverview["listeners"] }) {
  const t = useTranslations("overview.listeners");
  const locale = useLocale();
  const [showsTable, setShowsTable] = useState(false);
  const most = Math.max(1, ...weeks.map((week) => week.people));
  // A week is a plain date; UTC on both sides keeps it on its day.
  const day = new Intl.DateTimeFormat(locale, { day: "numeric", month: "numeric", timeZone: "UTC" });
  const start = (week: string) => day.format(new Date(`${week}T00:00:00Z`));

  return (
    <section aria-labelledby="listeners-title" className="space-y-3">
      <div>
        <h2 id="listeners-title" className="text-lg font-bold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <div className="space-y-4 rounded-xl border p-4 sm:p-5">
        {showsTable ? (
          <table className="w-full max-w-sm text-sm">
            <thead>
              <tr className="border-b text-left">
                <th scope="col" className="py-2 font-medium">{t("weekFrom")}</th>
                <th scope="col" className="py-2 text-right font-medium">{t("people")}</th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((week, index) => (
                <tr key={week.week} className="border-b last:border-0">
                  <td className="py-2">
                    {start(week.week)}
                    {index === weeks.length - 1 && ` (${t("running")})`}
                  </td>
                  <td className="py-2 text-right tabular-nums">{week.people}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div>
            <div role="img" aria-label={t("chart")} className="flex items-end gap-1 border-b sm:gap-2">
              {weeks.map((week, index) => (
                <div key={week.week} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                  <span className="text-xs tabular-nums sm:text-sm">{week.people}</span>
                  <div
                    className={cn(
                      "w-full max-w-10 rounded-t",
                      // The running week is unfinished, so it does not look like a drop.
                      index === weeks.length - 1 ? "border border-b-0 border-dashed border-foreground" : "bg-foreground"
                    )}
                    style={{ height: Math.round((week.people / most) * BAR_AREA_PX) }}
                  />
                </div>
              ))}
            </div>
            <div aria-hidden className="mt-1 flex gap-1 text-xs text-muted-foreground sm:gap-2">
              {weeks.map((week, index) => (
                // Phones have room for every other date; the newest one always shows.
                <span
                  key={week.week}
                  className={cn(
                    "flex w-0 flex-1 justify-center whitespace-nowrap",
                    (weeks.length - 1 - index) % 2 === 1 && "max-sm:invisible"
                  )}
                >
                  {start(week.week)}
                </span>
              ))}
            </div>
            <p className="mt-2 text-sm text-muted-foreground">{t("runningNote")}</p>
          </div>
        )}
        <Button variant="outline" onClick={() => setShowsTable(!showsTable)}>
          {showsTable ? t("showChart") : t("showTable")}
        </Button>
      </div>
    </section>
  );
}
