"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { fetchJson } from "@/lib/api/fetch-json";
import type { McpUsage } from "@/lib/mcp/usage-analytics";
import { TabEmpty, TabError, TabLoading } from "./tab-state";
import { useWhen } from "./use-when";

export function AiTab() {
  const t = useTranslations("operations.ai");
  return (
    <>
      <p className="text-muted-foreground">{t("description")}</p>
      <Usage />
    </>
  );
}

function Usage() {
  const t = useTranslations("operations.ai");
  const tPeople = useTranslations("operations");
  const when = useWhen();
  const query = useQuery({
    queryKey: ["admin-mcp-usage"],
    queryFn: () => fetchJson<{ usage: McpUsage[] }>("/api/admin/mcp-usage"),
  });

  if (query.isPending) return <TabLoading />;
  if (query.isError) return <TabError onRetry={() => query.refetch()} isRetrying={query.isFetching} />;
  if (query.data.usage.length === 0) return <TabEmpty text={t("empty")} />;

  return (
    <div className="rounded-xl border">
      <table className="w-full text-left [&_td]:px-4 [&_td]:py-3 [&_th]:px-4 [&_th]:py-3">
        {/* On a phone everything stands under the name, so there are no columns to name. */}
        <thead className="hidden text-sm text-muted-foreground sm:table-header-group">
          <tr className="border-b [&>th]:font-medium">
            <th scope="col">{t("who")}</th>
            <th scope="col">{t("client")}</th>
            <th scope="col">{t("calls")}</th>
            <th scope="col">{t("errors")}</th>
            <th scope="col">{t("last")}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {query.data.usage.map((row) => {
            const cells = [
              row.client ?? t("unknownClient"),
              t("callsCount", { count: row.calls }),
              t("errorsCount", { count: row.errors }),
              when.last(row.lastUsedAt),
            ];
            return (
              <tr key={`${row.userId} ${row.client}`}>
                <th scope="row" className="font-semibold [overflow-wrap:anywhere]">
                  {row.person ?? tPeople("deletedAccount")}
                  <span className="block text-sm font-normal text-muted-foreground sm:hidden">
                    {cells.join(" · ")}
                  </span>
                </th>
                {cells.map((cell, index) => (
                  <td key={index} className="hidden sm:table-cell">{cell}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
