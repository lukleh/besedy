import { getTranslations } from "next-intl/server";
import { FoldedSection, PageSection } from "@/components/sprava/page-section";
import { getAdminCapability, getCatalogCapability } from "@/lib/access/capabilities";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import { requireArchive } from "@/lib/archive";
import { getCatalogParts } from "@/lib/catalog/catalog-parts";
import prisma from "@/lib/db";
import { resolveTranscriptsPath } from "@/lib/paths";
import { CatalogName } from "./catalog-name";
import { CorrectionRules } from "./correction-rules";
import { SyncCatalog } from "./sync-catalog";
import { TranscriptExport } from "./transcript-export";
import { TranscriptOrder } from "./transcript-order";

/** The catalog itself: its name, rules, transcripts and the files it is made from. */
export default async function CatalogPage() {
  const { userId } = await requireSpravaPage("catalog");
  const archive = await requireArchive();
  const [t, parts, admin] = await Promise.all([
    getTranslations("catalogPage"),
    getCatalogCapability(archive.id, userId).then(getCatalogParts),
    getAdminCapability(userId),
  ]);

  return (
    <div className="max-w-3xl space-y-8">
      <h1 className="text-2xl font-bold">{t("title")}</h1>
      {parts.name && (
        <PageSection title={t("name.title")} description={t("name.description")}>
          <CatalogName catalogId={archive.id} name={archive.label ?? ""} />
        </PageSection>
      )}
      {parts.rules && (
        <PageSection title={t("rules.title")} description={t("rules.description")}>
          <CorrectionRules catalogId={archive.id} userId={userId} canEdit={parts.rules === "edit"} />
        </PageSection>
      )}
      {parts.transcriptExport && (
        <PageSection title={t("export.title")} description={t("export.description")}>
          <TranscriptExport catalogId={archive.id} />
        </PageSection>
      )}
      {/* Paths and what reads them stay with system administrators (ADR 0005). */}
      {admin.canAccessAdmin && (
        <div className="space-y-3">
          <FoldedSection title={t("files.title")} description={t("files.description")}>
            <SyncCatalog catalogId={archive.id} />
            <SourceFiles catalogId={archive.id} />
          </FoldedSection>
          <FoldedSection title={t("order.title")} description={t("order.description")}>
            <TranscriptOrder />
          </FoldedSection>
        </div>
      )}
    </div>
  );
}

async function SourceFiles({ catalogId }: { catalogId: string }) {
  const [t, source] = await Promise.all([
    getTranslations("catalogPage.files"),
    prisma.workflowGroup.findUniqueOrThrow({
      where: { id: catalogId },
      select: { archivedCatalogPath: true, metadataCatalogPath: true, duplicatesCatalogPath: true },
    }),
  ]);
  const rows = [
    [t("id"), catalogId],
    [t("archived"), source.archivedCatalogPath],
    [t("metadata"), source.metadataCatalogPath],
    [t("duplicates"), source.duplicatesCatalogPath ?? t("none")],
    [t("transcripts"), resolveTranscriptsPath(catalogId)],
  ];
  return (
    <>
      <dl className="space-y-3 text-sm">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-mono [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-muted-foreground">{t("readOnly")}</p>
    </>
  );
}
