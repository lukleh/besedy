import { z } from "zod";

const textDraftSchema = z.object({
  text: z.string(),
  baseText: z.string(),
  revisionId: z.string(),
});
const spanSchema = z.object({
  text: textDraftSchema.optional(),
  comment: z.string().optional(),
});

export type TextDraft = z.infer<typeof textDraftSchema>;
export type SpanDraft = z.infer<typeof spanSchema>;
export type Drafts = Record<string, SpanDraft>;

type Change = (current: SpanDraft) => SpanDraft;

// Span IDs are data keys. Never inherit names from Object.prototype.
function emptyDrafts(): Drafts {
  return Object.create(null);
}

function load(key: string): Drafts {
  // A failed read must abort the write. A successful read with damaged
  // content should still allow new edits and preserve every valid span.
  const raw = localStorage.getItem(key);
  if (!raw) return emptyDrafts();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return emptyDrafts();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyDrafts();
  const drafts = emptyDrafts();
  for (const [id, span] of Object.entries(value)) {
    const parsed = spanSchema.safeParse(span);
    if (parsed.success) drafts[id] = parsed.data;
  }
  return drafts;
}

export function readDrafts(key: string): Drafts {
  try {
    return load(key);
  } catch {
    return emptyDrafts();
  }
}

export function changeDraft(current: Drafts, spanId: string, change: Change): Drafts {
  const next = Object.assign(emptyDrafts(), current);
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
