import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { CorrectionDraftsProvider, useCorrectionDrafts } from "@/contexts/correction-drafts-context";

function openTab() {
  return renderHook(() => useCorrectionDrafts("user", "workspace"), {
    wrapper: CorrectionDraftsProvider,
  });
}

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.mocked(localStorage.getItem).mockImplementation((key) => stored.get(key) ?? null);
  vi.mocked(localStorage.setItem).mockImplementation((key, value) => void stored.set(key, value));
  vi.mocked(localStorage.removeItem).mockImplementation((key) => void stored.delete(key));
});

it("retains another tab's span through editing, clearing and reload", () => {
  const a = openTab();
  const b = openTab();
  act(() => a.result.current.setComment("one", "first"));
  act(() => b.result.current.setComment("two", "second"));
  expect(openTab().result.current.drafts).toEqual({
    one: { comment: "first" }, two: { comment: "second" },
  });
  act(() => b.result.current.clearComment("two", "second"));
  expect(openTab().result.current.drafts).toEqual({ one: { comment: "first" } });
});

it("rechecks the latest saved comment under the lock before clearing", () => {
  const writes: (() => void)[] = [];
  const request = vi.fn((_key: string, write: () => void) => writes.push(write));
  vi.stubGlobal("navigator", { locks: { request } });
  try {
    const a = openTab();
    const b = openTab();
    act(() => a.result.current.setComment("one", "submitted"));
    act(() => b.result.current.setComment("one", "newer"));
    act(() => a.result.current.clearComment("one", "submitted"));
    expect(writes).toHaveLength(3);
    for (const write of writes) write();
    expect(openTab().result.current.drafts).toEqual({ one: { comment: "newer" } });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps good spans and persists new edits after a damaged storage entry", () => {
  const key = "besedy-correction-drafts:v1:user:workspace";
  localStorage.setItem(key, JSON.stringify({ one: { comment: "good" }, bad: { text: 1 } }));
  const tab = openTab();
  act(() => tab.result.current.setComment("two", "new"));
  expect(openTab().result.current.drafts).toEqual({
    one: { comment: "good" }, two: { comment: "new" },
  });
  localStorage.setItem(key, "{");
  act(() => tab.result.current.setComment("three", "recovered"));
  expect(openTab().result.current.drafts.three.comment).toBe("recovered");
});

it("does not overwrite unread shared drafts when storage access fails", () => {
  const tab = openTab();
  act(() => tab.result.current.setComment("one", "existing"));
  vi.mocked(localStorage.getItem).mockImplementationOnce(() => { throw new Error("blocked"); });
  act(() => tab.result.current.setComment("two", "in memory"));
  expect(tab.result.current.drafts.two.comment).toBe("in memory");
  expect(openTab().result.current.drafts.one.comment).toBe("existing");
});

it("keeps an unprototyped draft map before and after edits and reload", () => {
  const tab = openTab();
  expect(Object.getPrototypeOf(tab.result.current.drafts)).toBeNull();
  act(() => tab.result.current.setComment("__proto__", "draft"));
  expect(Object.getPrototypeOf(tab.result.current.drafts)).toBeNull();
  const restored = openTab().result.current.drafts;
  expect(Object.getPrototypeOf(restored)).toBeNull();
  expect(restored["__proto__"].comment).toBe("draft");
});
