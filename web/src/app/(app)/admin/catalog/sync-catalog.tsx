"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { fetchJson } from "@/lib/api/fetch-json";
import { CatalogSyncStatus } from "./sync-status";

const syncResponseSchema = z.object({
  results: z.array(
    z.object({ groupId: z.string(), status: z.enum(["success", "skipped", "error"]) })
  ),
});

/** Reads the catalog's files on the server again. For system administrators. */
export function SyncCatalog({ catalogId }: { catalogId: string }) {
  const t = useTranslations("catalogPage.files");
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const sync = useMutation({
    mutationFn: () =>
      fetchJson<z.infer<typeof syncResponseSchema>>("/api/admin/catalog-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId: catalogId }),
        schema: syncResponseSchema,
      }),
    onSuccess: ({ results }) => {
      for (const queryKey of [
        ["catalog"],
        ["catalog-filter-options"],
        ["catalog-events-health", catalogId],
      ]) {
        queryClient.invalidateQueries({ queryKey });
      }
      const isUnchanged = results.find((item) => item.groupId === catalogId)?.status === "skipped";
      toast({ description: isUnchanged ? t("upToDate") : t("synced") });
    },
    // An administrator needs the cause, such as a broken line in a file.
    onError: (error) =>
      toast({ title: t("syncError"), description: error.message, variant: "destructive" }),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["catalog-sync-status", catalogId] }),
  });

  return (
    <>
      <CatalogSyncStatus catalogId={catalogId} />
      <Button variant="outline" onClick={() => sync.mutate()} disabled={sync.isPending}>
        {sync.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
        {t("sync")}
      </Button>
    </>
  );
}
