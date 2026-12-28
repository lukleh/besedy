"use client";

import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Loader2, Lock } from "lucide-react";
import { MarkdownContent } from "@/components/markdown-content";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { fetchJson } from "@/lib/api/fetch-json";
import { readStoredString, removeStoredValue, writeStoredString } from "@/lib/browser-storage";

/** Paragraphs and lists shown before the rest is asked for. */
const FIRST_BLOCKS = 4;

interface Guide {
  body: string;
  isDefault: boolean;
}

interface CorrectionRulesProps {
  catalogId: string;
  userId: string;
  canEdit: boolean;
}

/** The convention correctors share. A saved change applies at once. */
export function CorrectionRules(props: CorrectionRulesProps) {
  const t = useTranslations("catalogPage.rules");
  const query = useQuery({
    queryKey: ["correction-guide", props.catalogId],
    queryFn: () =>
      fetchJson<{ guide: Guide; canEdit: boolean }>(`/api/catalogs/${props.catalogId}/correction-guide`),
  });

  if (query.data) {
    // The answer is newer than the page, so a right taken away since then counts.
    const canEdit = props.canEdit && query.data.canEdit;
    // An open draft belongs to one person who may edit: it ends when either changes.
    const key = `${props.catalogId}:${props.userId}:${canEdit}`;
    return <Rules key={key} {...props} canEdit={canEdit} guide={query.data.guide} />;
  }
  if (query.isPending) return <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />;
  return (
    <>
      <p role="alert">{t("loadError")}</p>
      <Button variant="outline" onClick={() => query.refetch()} disabled={query.isFetching}>
        {t("retry")}
      </Button>
    </>
  );
}

function Rules({ catalogId, userId, canEdit, guide }: CorrectionRulesProps & { guide: Guide }) {
  const t = useTranslations("catalogPage.rules");
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const textId = useId();
  const [showsAll, setShowsAll] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);

  // Kept in the browser until saved or thrown away, so that leaving the page
  // or an update of the site does not lose what was written.
  const draftKey = `besedy-correction-rules-draft:${catalogId}:${userId}`;
  const [draft, setDraft] = useState(() => (canEdit ? readStoredString(draftKey) : null));
  const isChanged = draft !== null && draft !== guide.body;
  // Another tab may have stored something newer, which is not this one's to remove.
  const forget = () => {
    if (readStoredString(draftKey) === draft) removeStoredValue(draftKey);
  };
  const write = (text: string) => {
    setDraft(text);
    if (text === guide.body) forget();
    else writeStoredString(draftKey, text);
  };
  const close = () => {
    setDraft(null);
    forget();
  };

  const save = useMutation({
    mutationFn: (body: string) =>
      fetchJson(`/api/catalogs/${catalogId}/correction-guide`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["correction-guide", catalogId] });
      close();
      toast({ description: t("saved") });
    },
    onError: () => toast({ description: t("error"), variant: "destructive" }),
  });

  if (draft !== null) {
    return (
      <>
        <Textarea
          aria-label={t("title")}
          value={draft}
          onChange={(event) => write(event.target.value)}
          rows={16}
          disabled={save.isPending}
        />
        <p className="text-sm text-muted-foreground" role="status">
          {isChanged ? t("unsaved") : t("editHint")}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            // The built-in text is nobody's yet: saving it unchanged makes it the catalog's own.
            disabled={save.isPending || !draft.trim() || !(isChanged || guide.isDefault)}
            onClick={() => save.mutate(draft)}
          >
            {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {t("save")}
          </Button>
          <Button
            variant="outline"
            disabled={save.isPending}
            onClick={() => (isChanged ? setIsDiscarding(true) : close())}
          >
            {t("cancel")}
          </Button>
        </div>
        <AlertDialog open={isDiscarding} onOpenChange={setIsDiscarding}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("discardTitle")}</AlertDialogTitle>
              <AlertDialogDescription>{t("discardDescription")}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("keepWriting")}</AlertDialogCancel>
              <AlertDialogAction onClick={close}>{t("discard")}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    );
  }

  const blocks = guide.body.split(/\n\s*\n/);
  return (
    <>
      {canEdit && guide.isDefault && <p className="text-sm text-muted-foreground">{t("default")}</p>}
      <div id={textId} className="text-sm leading-7">
        <MarkdownContent markdown={showsAll ? guide.body : blocks.slice(0, FIRST_BLOCKS).join("\n\n")} />
      </div>
      <div className="flex flex-wrap gap-2">
        {blocks.length > FIRST_BLOCKS && (
          <Button
            variant="outline"
            aria-expanded={showsAll}
            aria-controls={textId}
            onClick={() => setShowsAll(!showsAll)}
          >
            {showsAll ? t("showLess") : t("showAll")}
          </Button>
        )}
        {canEdit && (
          <Button variant="outline" onClick={() => setDraft(guide.body)}>
            {t("edit")}
          </Button>
        )}
      </div>
      {!canEdit && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Lock className="h-4 w-4 shrink-0" />
          {t("readOnly")}
        </p>
      )}
    </>
  );
}
