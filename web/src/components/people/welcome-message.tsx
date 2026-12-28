"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Check, Copy, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { prefersShareSheet, shareOrCopyText, type ShareLinkOutcome } from "@/lib/share-link";

/** Besedy sends no e-mail, so whoever adds a person passes this on. */
export function WelcomeMessage({ email }: { email: string }) {
  const t = useTranslations("people.welcome");
  const [result, setResult] = useState<ShareLinkOutcome | "failed" | null>(null);
  const message = t("message", { url: window.location.origin, email });

  const isDone = result === "shared" || result === "copied";
  // Dialogs render in the browser only, so the device can be asked directly.
  const sharesOnThisDevice = prefersShareSheet();

  const send = async () => {
    try {
      setResult(await shareOrCopyText(message));
    } catch {
      setResult("failed");
    }
  };

  return (
    <div className="space-y-3 rounded-md border p-3">
      <p className="text-sm">{t("noEmail")}</p>
      <p className="select-text whitespace-pre-line rounded bg-muted p-3 text-sm [overflow-wrap:anywhere]">
        {message}
      </p>
      <Button type="button" variant="outline" onClick={send}>
        {isDone ? (
          <Check className="h-4 w-4" />
        ) : sharesOnThisDevice ? (
          <Send className="h-4 w-4" />
        ) : (
          <Copy className="h-4 w-4" />
        )}
        {isDone ? t(result) : sharesOnThisDevice ? t("share") : t("copy")}
      </Button>
      {result === "failed" && (
        <p role="alert" className="text-sm text-destructive">
          {t("failed")}
        </p>
      )}
    </div>
  );
}
