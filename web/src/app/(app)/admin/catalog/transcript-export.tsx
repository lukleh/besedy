import { Download } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

export function TranscriptExport({ catalogId }: { catalogId: string }) {
  const t = useTranslations("catalogPage.export");
  const href = (mode: "zip" | "txt") => `/api/catalogs/${catalogId}/transcript-export?mode=${mode}`;
  return (
    <div className="flex flex-wrap gap-2">
      {(["zip", "txt"] as const).map((mode) => (
        <Button key={mode} variant="outline" asChild>
          {/* A new tab, so that a refusal does not replace the page. */}
          <a href={href(mode)} target="_blank" rel="noopener">
            <Download className="h-4 w-4" />
            {t(mode)}
          </a>
        </Button>
      ))}
    </div>
  );
}
