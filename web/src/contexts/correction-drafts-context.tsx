"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  changeDraft, persistDraftChange, readDrafts,
  type Drafts, type SpanDraft, type TextDraft,
} from "@/lib/correction/draft-storage";

type DraftScopes = Record<string, Drafts>;

interface CorrectionDraftsContextValue {
  scopes: DraftScopes;
  restore: (key: string, drafts: Drafts) => void;
  update: (key: string, spanId: string, change: (current: SpanDraft) => SpanDraft) => void;
}

const CorrectionDraftsContext = createContext<CorrectionDraftsContextValue | undefined>(undefined);

/** Own drafts above route and responsive layout changes, including the storage fallback. */
export function CorrectionDraftsProvider({ children }: { children: ReactNode }) {
  const [scopes, setScopes] = useState<DraftScopes>({});

  const restore = useCallback((key: string, drafts: Drafts) => {
    setScopes((current) => current[key] ? current : { ...current, [key]: drafts });
  }, []);

  const update = useCallback((key: string, spanId: string, change: (current: SpanDraft) => SpanDraft) => {
    setScopes((current) => ({
      ...current,
      [key]: changeDraft(current[key] ?? readDrafts(key), spanId, change),
    }));
    void persistDraftChange(key, spanId, change);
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
  const storedDrafts = useMemo(() => readDrafts(key), [key]);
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
