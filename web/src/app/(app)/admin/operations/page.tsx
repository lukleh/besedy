import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { cn } from "@/lib/utils";
import { getWebVersionShare } from "@/lib/web-update/version-share";
import { AiTab } from "./ai-tab";
import { ErrorsTab } from "./errors-tab";
import { HistoryTab } from "./history-tab";

const TABS = ["history", "errors", "ai"] as const;

interface OperationsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** What happened: changes people made, errors in browsers and questions from AI assistants. */
export default async function OperationsPage({ searchParams }: OperationsPageProps) {
  await requireSpravaPage("operations");
  const [t, { tab }] = await Promise.all([getTranslations("operations"), searchParams]);
  const active = TABS.find((name) => name === tab) ?? TABS[0];

  return (
    <div className="max-w-5xl space-y-6">
      <h1 className="text-2xl font-bold">{t("title")}</h1>
      <nav aria-label={t("title")} className="flex gap-1 border-b sm:gap-2">
        {TABS.map((name) => (
          <Link
            key={name}
            href={`/admin/operations?tab=${name}`}
            aria-current={name === active ? "page" : undefined}
            className={cn(
              "-mb-px inline-flex min-h-11 items-center border-b-2 px-3",
              name === active
                ? "border-foreground font-semibold"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            <span className="sm:hidden">{t(`tabs.${name}Short`)}</span>
            <span className="hidden sm:inline">{t(`tabs.${name}`)}</span>
          </Link>
        ))}
      </nav>
      {active === "history" && <HistoryTab />}
      {active === "errors" && (
        <>
          <ErrorsTab />
          <WebVersion />
        </>
      )}
      {active === "ai" && <AiTab />}
    </div>
  );
}

async function WebVersion() {
  const [t, share] = await Promise.all([getTranslations("operations.version"), getWebVersionShare()]);
  if (!share) return null;
  return (
    <div className="rounded-xl border p-4">
      <p className="font-semibold">{t("share", share)}</p>
      {share.current < share.seen && <p className="text-sm text-muted-foreground">{t("others")}</p>}
    </div>
  );
}
