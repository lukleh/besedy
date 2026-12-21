"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

/** Says what could not be loaded, with a retry where one can help. */
export function CorrectionLoadError({
  message,
  onRetry,
  children,
}: {
  message: string;
  onRetry?: () => void;
  /** Further ways out, beside the retry */
  children?: ReactNode;
}) {
  const t = useTranslations("correction");
  return (
    <div className="rounded-lg border bg-muted/50 p-4" role="alert">
      <p className="text-sm">{message}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {onRetry && (
          <Button variant="outline" onClick={onRetry} data-native-space>
            {t("segmentLinkRetry")}
          </Button>
        )}
        {children}
      </div>
    </div>
  );
}
