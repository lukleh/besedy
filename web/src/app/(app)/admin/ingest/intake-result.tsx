"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import type { RecordingIntakeDto } from "@/lib/ingest/types";

export function IntakeResult({
  intake,
  retryPending,
  onRetry,
}: {
  intake: RecordingIntakeDto;
  retryPending: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations("admin.ingest");
  const recording = intake.audioHash &&
    (intake.status === "SUCCEEDED" || intake.status === "REJECTED");
  const eventId = intake.status === "SUCCEEDED" ? intake.eventId : null;
  const retry = !intake.jobId && (
    intake.status === "REMOVING" ||
    ((intake.status === "UPLOADING" || intake.status === "QUEUED") &&
      intake.receivedBytes === intake.sizeBytes)
  );
  if (!recording && eventId == null && !intake.errorCode && !retry) {
    return <span className="text-muted-foreground">—</span>;
  }

  return (
    <div className="space-y-1">
      {recording && intake.audioHash && (
        <Link
          href={`/catalog/${intake.catalogId}/recording/${intake.audioHash}`}
          className="font-mono text-xs underline"
        >
          {intake.audioHash.slice(0, 12)}…
        </Link>
      )}
      {eventId != null && (
        <Link
          href={`/catalog/${intake.catalogId}/event/${eventId}`}
          className="block text-xs underline"
          data-testid="ingest-event-link"
        >
          {t("jobs.event", { id: eventId })}
        </Link>
      )}
      {intake.errorCode && (
        <div className={intake.errorCode === "submit_unconfirmed" ? "text-muted-foreground" : "text-destructive"}>
          <div>
            {t.has(`errors.${intake.errorCode}`)
              ? t(`errors.${intake.errorCode}`)
              : intake.errorCode}
          </div>
          {intake.errorMessage && intake.status !== "REJECTED" && (
            <div className="max-w-[24rem] truncate text-xs text-muted-foreground" title={intake.errorMessage}>
              {intake.errorMessage}
            </div>
          )}
        </div>
      )}
      {retry && (
        <Button type="button" size="sm" variant="outline" onClick={onRetry} disabled={retryPending}>
          {t("jobs.retrySubmit")}
        </Button>
      )}
    </div>
  );
}
