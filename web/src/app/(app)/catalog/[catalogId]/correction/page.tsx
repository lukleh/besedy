import { notFound } from "next/navigation";
import { requireCatalogPageAccess } from "@/lib/access/catalog-page-access";
import { CorrectionOverviewPage } from "@/components/correction/correction-overview";
import { OVERVIEW_TABS } from "@/lib/correction/overview-status";

interface CorrectionOverviewRouteProps {
  params: Promise<{ catalogId: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}

export default async function CorrectionOverviewRoute({
  params,
  searchParams,
}: CorrectionOverviewRouteProps) {
  const [{ catalogId }, { tab }] = await Promise.all([params, searchParams]);
  const { capability } = await requireCatalogPageAccess(catalogId);

  // The overview is for people who correct, like the correction page every
  // row leads to; the reader panel on a recording is what everybody else sees
  // of the work.
  if (!capability.canCorrectTranscripts) {
    notFound();
  }

  return <CorrectionOverviewPage
      catalogId={catalogId}
      initialTab={OVERVIEW_TABS.find((name) => name === tab)}
    />;
}
