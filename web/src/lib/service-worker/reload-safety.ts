/**
 * What makes an automatic update wait: something running that a reload would
 * interrupt. An update the person asks for is never held back. Unsaved edits
 * do not block updates; drafts of corrections and of the rules are stored and survive a reload.
 */
export type ReloadBlockerKind =
  | "audio"
  /** An offline download is in flight; an automatic reload would interrupt it. */
  | "download"
  /** An administrator is uploading recordings; a reload would lose the files. */
  | "upload";

export const RELOAD_BLOCKER_KINDS: readonly ReloadBlockerKind[] = [
  "audio",
  "download",
  "upload",
];

export function isReloadBlockerKind(value: unknown): value is ReloadBlockerKind {
  return typeof value === "string" && (RELOAD_BLOCKER_KINDS as readonly string[]).includes(value);
}

export interface ReloadSafetySummary {
  automaticBlockerKinds: ReloadBlockerKind[];
}

export const EMPTY_RELOAD_SAFETY_SUMMARY: ReloadSafetySummary = {
  automaticBlockerKinds: [],
};
