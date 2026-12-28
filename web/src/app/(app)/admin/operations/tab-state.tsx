"use client";

import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

export function TabLoading() {
  return (
    <div className="flex justify-center py-12">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  );
}

export function TabError({ onRetry, isRetrying }: { onRetry: () => void; isRetrying: boolean }) {
  const t = useTranslations("operations");
  return (
    <div className="space-y-4">
      <p role="alert">{t("loadError")}</p>
      <Button variant="outline" className="h-11" onClick={onRetry} disabled={isRetrying}>
        {t("retry")}
      </Button>
    </div>
  );
}

export function TabEmpty({ text }: { text: string }) {
  return <p className="rounded-xl border px-4 py-8 text-center text-muted-foreground">{text}</p>;
}
