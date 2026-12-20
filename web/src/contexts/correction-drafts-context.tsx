"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { z } from "zod";

const textDraftSchema = z.object({
  text: z.string(),
  baseText: z.string(),
  revisionId: z.string(),
});
const draftsSchema = z.record(z.string(), z.object({
  text: textDraftSchema.optional(),
  comment: z.string().optional(),
}));

type TextDraft = z.infer<typeof textDraftSchema>;
type Drafts = z.infer<typeof draftsSchema>;
type SpanDraft = Drafts[string];
type DraftScopes = Record<string, Drafts>;

interface CorrectionDraftsContextValue {
  scopes: DraftScopes;
  restore: (key: string, drafts: Drafts) => void;
  update: (key: string, spanId: string, change: (current: SpanDraft) => SpanDraft) => void;
}

const CorrectionDraftsContext = createContext<CorrectionDraftsContextValue | undefined>(undefined);

function readDrafts(key: string): Drafts | undefined {
  try {
    const parsed = draftsSchema.safeParse(JSON.parse(localStorage.getItem(key) ?? "{}"));
    return parsed.success ? parsed.data : {};
  } catch (error) {
    // Don't overwrite another tab's drafts when storage is inaccessible.
    return error instanceof SyntaxError ? {} : undefined;
  }
}

/** Own drafts above route and responsive layout changes, including the storage fallback. */
export function CorrectionDraftsProvider({ children }: { children: ReactNode }) {
  const [scopes, setScopes] = useState<DraftScopes>({});

  const restore = useCallback((key: string, drafts: Drafts) => {
    setScopes((current) => current[key] ? current : { ...current, [key]: drafts });
  }, []);

  const update = useCallback((key: string, spanId: string, change: (current: SpanDraft) => SpanDraft) => {
    function edit(current: Drafts) {
      const next = { ...current };
      const draft = change(current[spanId] ?? {});
      if (draft.text || draft.comment) next[spanId] = draft;
      else delete next[spanId];
      return next;
    }

    setScopes((current) => ({ ...current, [key]: edit(current[key] ?? readDrafts(key) ?? {}) }));

    // Apply just this edit to the latest shared copy, including conditional clears.
    function persist() {
      const stored = readDrafts(key);
      if (!stored) return;
      const next = edit(stored);
      if (Object.keys(next).length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    }
    try {
      if (navigator.locks) void navigator.locks.request(key, persist).catch(() => {});
      else persist();
    } catch {
      // The provider keeps edits in memory when storage is unavailable.
    }
  }, []);

  const value = useMemo(() => ({ scopes, restore, update }), [scopes, restore, update]);

  return (
    <CorrectionDraftsContext.Provider value={value}>
      {children}
    </CorrectionDraftsContext.Provider>
  );
}

/**
 * Local drafts are kept in the browser, so they survive navigation, a reload,
 * an app update and closing the tab; nothing has to hold those back. Only
 * explicit commands save to the server.
 */
export function useCorrectionDrafts(userId: string, workspaceId: string) {
  const context = useContext(CorrectionDraftsContext);
  if (!context) throw new Error("useCorrectionDrafts must be used within a CorrectionDraftsProvider");
  const { scopes, restore, update } = context;
  const key = `besedy-correction-drafts:v1:${userId}:${workspaceId}`;
  const storedDrafts = useMemo(() => readDrafts(key) ?? {}, [key]);
  const drafts = scopes[key] ?? storedDrafts;

  useEffect(() => {
    restore(key, storedDrafts);
  }, [key, restore, storedDrafts]);

  const setText = useCallback((spanId: string, text: TextDraft | undefined) => {
    update(key, spanId, (draft) => ({ ...draft, text }));
  }, [key, update]);

  const setComment = useCallback((spanId: string, comment: string) => {
    // A note of nothing but spaces looks empty and is no unsaved work.
    update(key, spanId, (draft) => ({ ...draft, comment: comment.trim() ? comment : undefined }));
  }, [key, update]);

  const clearText = useCallback((spanId: string, submittedText: string) => {
    update(key, spanId, (draft) => draft.text?.text === submittedText ? { ...draft, text: undefined } : draft);
  }, [key, update]);

  const clearComment = useCallback((spanId: string, submittedComment: string) => {
    update(key, spanId, (draft) => draft.comment === submittedComment ? { ...draft, comment: undefined } : draft);
  }, [key, update]);

  return { drafts, setText, setComment, clearText, clearComment };
}
