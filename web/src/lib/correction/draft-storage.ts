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

export type TextDraft = z.infer<typeof textDraftSchema>;
export type Drafts = z.infer<typeof draftsSchema>;
export type SpanDraft = Drafts[string];

type Change = (current: SpanDraft) => SpanDraft;

function load(key: string): Drafts {
  return draftsSchema.parse(JSON.parse(localStorage.getItem(key) ?? "{}"));
}

export function readDrafts(key: string): Drafts {
  try {
    return load(key);
  } catch {
    return {};
  }
}

export function changeDraft(current: Drafts, spanId: string, change: Change): Drafts {
  const next = { ...current };
  const draft = change(current[spanId] ?? {});
  if (draft.text || draft.comment) next[spanId] = draft;
  else delete next[spanId];
  return next;
}

/** Apply only the edit, including conditional clears, to the latest shared copy. */
export async function persistDraftChange(key: string, spanId: string, change: Change) {
  function write() {
    const next = changeDraft(load(key), spanId, change);
    if (Object.keys(next).length) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
  }

  try {
    if (navigator.locks) await navigator.locks.request(key, write);
    else write();
  } catch {
    // Keep the provider's in-memory drafts if reading, locking or writing fails.
  }
}
