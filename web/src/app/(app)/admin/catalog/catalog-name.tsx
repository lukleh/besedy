"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { fetchJson } from "@/lib/api/fetch-json";

export function CatalogName({ catalogId, name }: { catalogId: string; name: string }) {
  const t = useTranslations("catalogPage.name");
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [value, setValue] = useState(name);

  const save = useMutation({
    mutationFn: () =>
      fetchJson(`/api/catalogs/${catalogId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: value.trim() || null }),
      }),
    onSuccess: () => {
      // The name also stands on other pages: the header, the list of users.
      for (const queryKey of [["archive"], ["catalogs"], ["admin-users"]]) {
        queryClient.invalidateQueries({ queryKey, refetchType: "all" });
      }
      router.refresh();
      toast({ description: t("saved") });
    },
    onError: () => toast({ description: t("error"), variant: "destructive" }),
  });

  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <Input
        aria-label={t("title")}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        maxLength={100}
        disabled={save.isPending}
        className="min-w-48 flex-1"
      />
      <Button type="submit" disabled={save.isPending || value.trim() === name}>
        {t("save")}
      </Button>
    </form>
  );
}
