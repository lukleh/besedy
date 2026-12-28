"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { ArrowLeft, Loader2, Settings, Shield } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useCatalogContext } from "@/hooks/use-catalog-context";
import { ApiError, fetchJson } from "@/lib/api/fetch-json";
import { PeopleSection } from "@/components/people/people-section";
import { CatalogSettingsConfigCard } from "./catalog-settings-config-card";
import { CatalogSettingsCorrectionGuideCard } from "./catalog-settings-correction-guide-card";
import { CatalogSettingsEventHealthCard } from "./catalog-settings-event-health-card";
import { CatalogSettingsLookupsCard } from "./catalog-settings-lookups-card";
import { CatalogSettingsTranscriptExportsCard } from "./catalog-settings-transcript-exports-card";
import {
  catalogConfigSchema,
  catalogSyncResponseSchema,
  eventCatalogHealthSchema,
  type CatalogConfig,
  type CatalogConfigDraft,
  type CatalogSettingsContentProps,
  type CatalogSyncResponse,
  type EventCatalogHealth,
} from "./catalog-settings-content-types";

export default function CatalogSettingsContent({
  catalogId,
  cards,
  canEditPathsAndFlags = false,
  skipCatalogValidation = false,
}: CatalogSettingsContentProps) {
  // Places the parts of the catalog the server page found this person may see.
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { catalogNotFound, catalogValidationLoading } = useCatalogContext(
    catalogId,
    {
      skipCatalogValidation,
    }
  );
  const t = useTranslations("catalogSettings");

  const [isEditingConfig, setIsEditingConfig] = useState(false);
  const [configDraft, setConfigDraft] = useState<CatalogConfigDraft | null>(
    null
  );

  // Fetch catalog configuration only when policy allows config management.
  const {
    data: catalogConfig,
    isLoading: loadingConfig,
    error: configError,
  } = useQuery<CatalogConfig>({
    queryKey: ["catalog-config", catalogId],
    queryFn: async () => {
      try {
        return await fetchJson<CatalogConfig>(`/api/catalogs/${catalogId}`, {
          schema: catalogConfigSchema,
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 403) {
          throw new Error(
            "Admin access required to view catalog configuration"
          );
        }
        throw error;
      }
    },
    enabled:
      cards.configuration && !catalogNotFound && !catalogValidationLoading,
  });

  // Sync form draft from server data - valid external system sync pattern
  useEffect(() => {
    if (!catalogConfig || isEditingConfig) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setConfigDraft({
      label: catalogConfig.label ?? "",
      archivedCatalogPath: catalogConfig.archivedCatalogPath ?? "",
      metadataCatalogPath: catalogConfig.metadataCatalogPath ?? "",
      duplicatesCatalogPath: catalogConfig.duplicatesCatalogPath ?? "",
    });
  }, [catalogConfig, isEditingConfig]);

  const updateCatalogConfig = useMutation({
    mutationFn: async (payload: {
      label: string | null;
      archivedCatalogPath?: string;
      metadataCatalogPath?: string;
      duplicatesCatalogPath?: string | null;
    }) => {
      return fetchJson(`/api/catalogs/${catalogId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["catalog-config", catalogId],
      });
      queryClient.invalidateQueries({ queryKey: ["catalogs"] });
      queryClient.invalidateQueries({ queryKey: ["archive"] });
      // Invalidate admin users list since it displays catalog names
      queryClient.invalidateQueries({
        queryKey: ["admin-users"],
        refetchType: "all",
      });
      setIsEditingConfig(false);
      toast({
        title: t("toasts.settingsUpdated"),
        description: t("toasts.settingsUpdatedDesc"),
      });
    },
    onError: (error: Error) => {
      toast({
        title: t("toasts.error"),
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const syncCatalogData = useMutation({
    mutationFn: async () => {
      return fetchJson<CatalogSyncResponse>("/api/admin/catalog-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId: catalogId }),
        schema: catalogSyncResponseSchema,
      });
    },
    onSuccess: (response) => {
      queryClient.invalidateQueries({ queryKey: ["catalog"] });
      queryClient.invalidateQueries({ queryKey: ["catalog-filter-options"] });
      queryClient.invalidateQueries({
        queryKey: ["catalog-events-health", catalogId],
      });

      const result = response.results.find(
        (item) => item.groupId === catalogId
      );
      if (result?.status === "skipped") {
        toast({
          title: t("toasts.catalogSyncSkipped"),
          description: t("toasts.catalogSyncSkippedDesc"),
        });
        return;
      }

      toast({
        title: t("toasts.catalogSynced"),
        description: t("toasts.catalogSyncedDesc"),
      });
    },
    onError: (error: Error) => {
      toast({
        title: t("toasts.error"),
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["catalog-sync-status", catalogId] }),
  });

  const {
    data: eventHealth,
    isLoading: loadingEventHealth,
    error: eventHealthError,
  } = useQuery<EventCatalogHealth>({
    queryKey: ["catalog-events-health", catalogId, true],
    queryFn: () =>
      fetchJson<EventCatalogHealth>(
        `/api/catalogs/${catalogId}/events/health?includeInactive=true`,
        {
          schema: eventCatalogHealthSchema,
        }
      ),
    enabled: cards.eventHealth && !catalogNotFound && !catalogValidationLoading,
  });

  const startEditingConfig = () => {
    if (!catalogConfig) return;
    setConfigDraft({
      label: catalogConfig.label ?? "",
      archivedCatalogPath: catalogConfig.archivedCatalogPath ?? "",
      metadataCatalogPath: catalogConfig.metadataCatalogPath ?? "",
      duplicatesCatalogPath: catalogConfig.duplicatesCatalogPath ?? "",
    });
    setIsEditingConfig(true);
  };

  const cancelEditingConfig = () => {
    if (catalogConfig) {
      setConfigDraft({
        label: catalogConfig.label ?? "",
        archivedCatalogPath: catalogConfig.archivedCatalogPath ?? "",
        metadataCatalogPath: catalogConfig.metadataCatalogPath ?? "",
        duplicatesCatalogPath: catalogConfig.duplicatesCatalogPath ?? "",
      });
    }
    setIsEditingConfig(false);
  };

  const saveCatalogConfig = () => {
    if (!configDraft) return;

    const archived = configDraft.archivedCatalogPath.trim();
    const metadata = configDraft.metadataCatalogPath.trim();

    if (!archived || !metadata) {
      toast({
        title: t("toasts.validationError"),
        description: t("toasts.validationErrorDesc"),
        variant: "destructive",
      });
      return;
    }

    const normalizeOptional = (value: string) => {
      const trimmed = value.trim();
      return trimmed === "" ? null : trimmed;
    };

    // The server refuses source-path changes from catalog administrators,
    // so they send only what they may change.
    if (!canEditPathsAndFlags) {
      updateCatalogConfig.mutate({ label: normalizeOptional(configDraft.label) });
      return;
    }

    updateCatalogConfig.mutate({
      label: normalizeOptional(configDraft.label),
      archivedCatalogPath: archived,
      metadataCatalogPath: metadata,
      duplicatesCatalogPath: normalizeOptional(
        configDraft.duplicatesCatalogPath
      ),
    });
  };

  const handleTranscriptExportDownload = (mode: "zip" | "txt") => {
    const params = new URLSearchParams({
      mode,
      includeInactive: "true",
    });
    window.open(
      `/api/catalogs/${catalogId}/transcript-export?${params.toString()}`,
      "_blank"
    );
  };

  const missingCatalogError =
    configError instanceof ApiError && configError.status === 404;

  if (catalogValidationLoading) {
    return (
      <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </div>
    );
  }

  if (catalogNotFound || missingCatalogError) {
    return (
      <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="text-center">
          <Shield className="mx-auto h-12 w-12 text-muted-foreground" />
          <h2 className="mt-4 text-lg font-medium">{t("notFound.title")}</h2>
          <p className="mt-2 text-muted-foreground">
            {t("notFound.description", { catalogId })}
          </p>
          <Button
            variant="outline"
            className="mt-4"
            onClick={() => router.push("/catalog")}
          >
            <ArrowLeft className="mr-2 h-4 w-4" />
            {t("notFound.goToCatalogs")}
          </Button>
        </div>
      </div>
    );
  }

  // A person with nothing else here gets a page about people, not a section of
  // a page about the catalog.
  const hasOtherCards = Object.entries(cards).some(
    ([card, isShown]) => isShown && card !== "access"
  );

  return (
    <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
      {hasOtherCards && (
        <div>
          <div className="flex items-center gap-2">
            <Settings className="h-5 w-5" />
            <h1 className="text-2xl font-bold">{t("titleDefault")}</h1>
          </div>
          <p className="text-muted-foreground">{t("description")}</p>
        </div>
      )}

      {cards.access && (
        <PeopleSection catalogId={catalogId} heading={hasOtherCards ? "h2" : "h1"} />
      )}

      {cards.transcriptExports && (
        <CatalogSettingsTranscriptExportsCard
          onDownload={handleTranscriptExportDownload}
        />
      )}

      {cards.lookups && <CatalogSettingsLookupsCard catalogId={catalogId} />}

      {cards.correctionGuide && (
        <CatalogSettingsCorrectionGuideCard catalogId={catalogId} />
      )}

      {/* Catalog Configuration - Only visible to admins */}
      {cards.configuration && (
        <CatalogSettingsConfigCard
          catalogId={catalogId}
          catalogConfig={catalogConfig}
          configDraft={configDraft}
          configError={configError instanceof Error ? configError : null}
          canEditPathsAndFlags={canEditPathsAndFlags}
          isEditing={isEditingConfig}
          isLoading={loadingConfig}
          isSyncPending={syncCatalogData.isPending}
          isUpdatePending={updateCatalogConfig.isPending}
          onCancelEditing={cancelEditingConfig}
          onDraftChange={(updater) =>
            setConfigDraft((prev) => (prev ? updater(prev) : prev))
          }
          onSave={saveCatalogConfig}
          onStartEditing={startEditingConfig}
          onSync={() => syncCatalogData.mutate()}
        />
      )}

      {cards.eventHealth && (
        <CatalogSettingsEventHealthCard
          catalogId={catalogId}
          error={eventHealthError instanceof Error ? eventHealthError : null}
          health={eventHealth}
          isLoading={loadingEventHealth}
        />
      )}
    </div>
  );
}
