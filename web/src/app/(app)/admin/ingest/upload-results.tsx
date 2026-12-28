"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { fetchJson } from "@/lib/api/fetch-json";
import { uploadResultListSchema } from "@/lib/ingest/types";
import { IntakeList, IntakeRow, refetchWhileActive } from "./intake-list";

/** What went wrong on the server, where a reader of the results can do nothing about it. */
const SERVER_ERRORS: ReadonlySet<string> = new Set([
  "submit_failed",
  "intake_missing",
  "intake_invalid",
  "catalog_missing",
  "worker_failed",
  "job_missing",
]);

/** The uploads for those who do not upload: how each turned out, and nothing to change. */
export function UploadResults({ catalogId }: { catalogId: string }) {
  const t = useTranslations("admin.ingest");
  const query = useQuery({
    queryKey: ["upload-results", catalogId],
    queryFn: () =>
      fetchJson(`/api/catalogs/${catalogId}/uploads`, { schema: uploadResultListSchema }),
    refetchInterval: refetchWhileActive,
  });

  return (
    <div className="space-y-6" data-testid="upload-results-page">
      <div>
        <h1 className="text-2xl font-bold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("results.description")}</p>
      </div>
      <IntakeList query={query}>
        {(intake, connectionLost) => (
          <IntakeRow
            key={intake.id}
            catalogId={catalogId}
            intake={intake}
            uploader={intake.uploaderName}
            connectionLost={connectionLost || intake.statusUnconfirmed}
            error={
              intake.errorCode &&
              // The ordinary words of some errors tell an administrator what to do or name parts of the server.
              (SERVER_ERRORS.has(intake.errorCode)
                ? t("results.errors.unknown")
                : t.has(`results.errors.${intake.errorCode}`)
                  ? t(`results.errors.${intake.errorCode}`)
                  : t(`errors.${intake.errorCode}`))
            }
          />
        )}
      </IntakeList>
    </div>
  );
}
