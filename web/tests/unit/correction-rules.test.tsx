import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CorrectionRules } from "@/app/(app)/admin/catalog/correction-rules";
import { fetchJson } from "@/lib/api/fetch-json";

const store = vi.hoisted(() => new Map<string, string>());
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/api/fetch-json", () => ({ fetchJson: vi.fn() }));
vi.mock("@/lib/browser-storage", () => ({
  readStoredString: (key: string) => store.get(key) ?? null,
  writeStoredString: (key: string, value: string) => store.set(key, value),
  removeStoredValue: (key: string) => store.delete(key),
}));

const button = (name: string) => screen.getByRole("button", { name });

async function open({ canEdit = true, userId = "u1", isDefault = false, text = "Saved rules", mayStillEdit = true } = {}) {
  let body = text;
  vi.mocked(fetchJson).mockImplementation(async (_url, init) => {
    if (init?.method === "PUT") body = JSON.parse(String(init.body)).body;
    return { guide: { body, isDefault }, canEdit: mayStillEdit };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (props: { userId: string; canEdit: boolean }) => (
    <QueryClientProvider client={client}>
      <CorrectionRules catalogId="c1" {...props} />
    </QueryClientProvider>
  );
  const view = render(page({ userId, canEdit }));
  await screen.findByText(canEdit && mayStillEdit ? "edit" : "readOnly").catch(() => screen.findByRole("textbox"));
  return { ...view, show: (props: { userId: string; canEdit: boolean }) => view.rerender(page(props)) };
}

describe("transcript check rules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
  });

  it("only reads for somebody who may not change them, and says who may", async () => {
    store.set("besedy-correction-rules-draft:c1:u1", "Left over from an earlier role");
    await open({ canEdit: false });
    expect(screen.getByText("Saved rules")).toBeInTheDocument();
    expect(screen.getByText("readOnly")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "edit" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("only reads when the right was taken away after the page was sent", async () => {
    store.set("besedy-correction-rules-draft:c1:u1", "Left over from an earlier role");
    await open({ mayStillEdit: false });
    expect(screen.getByText("readOnly")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("shows long rules in part until all of them are asked for", async () => {
    const first = await open({ text: "One\n\nTwo" });
    expect(screen.queryByRole("button", { name: "showAll" })).not.toBeInTheDocument();
    first.unmount();

    await open({ text: "One\n\nTwo\n\nThree\n\nFour\n\nFive" });
    expect(screen.getByText("Four")).toBeInTheDocument();
    expect(screen.queryByText("Five")).not.toBeInTheDocument();
    await userEvent.click(button("showAll"));
    expect(screen.getByText("Five")).toBeInTheDocument();
  });

  it("keeps what was written when the page is left, for that person only", async () => {
    const first = await open();
    await userEvent.click(button("edit"));
    await userEvent.type(screen.getByRole("textbox"), " and more");
    expect(screen.getByRole("status")).toHaveTextContent("unsaved");
    first.unmount();

    const other = await open({ userId: "u2" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    other.unmount();

    await open();
    expect(screen.getByRole("textbox")).toHaveValue("Saved rules and more");
  });

  it.each([
    ["may no longer edit", { userId: "u1", canEdit: false }],
    ["is somebody else", { userId: "u2", canEdit: true }],
  ])("puts an open draft away when the person %s", async (_, person) => {
    const { show } = await open();
    await userEvent.click(button("edit"));
    await userEvent.type(screen.getByRole("textbox"), " and more");
    show(person);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("Saved rules")).toBeInTheDocument();
  });

  it.each([
    ["saves", ["save"]],
    ["discards", ["cancel", "discard"]],
  ])("keeps newer text from another tab when this one %s its own", async (_, clicks) => {
    await open();
    await userEvent.click(button("edit"));
    await userEvent.type(screen.getByRole("textbox"), "!");
    store.set("besedy-correction-rules-draft:c1:u1", "Newer text");
    for (const name of clicks) await userEvent.click(button(name));
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
    expect([...store.values()]).toEqual(["Newer text"]);
  });

  it("saves the text and forgets the draft", async () => {
    await open();
    await userEvent.click(button("edit"));
    expect(button("save")).toBeDisabled();
    await userEvent.type(screen.getByRole("textbox"), "!");
    await userEvent.click(button("save"));
    expect(await screen.findByText("Saved rules!")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(store.size).toBe(0);
  });

  it("asks before it throws changes away", async () => {
    await open();
    await userEvent.click(button("edit"));
    await userEvent.type(screen.getByRole("textbox"), "!");
    await userEvent.click(button("cancel"));
    await userEvent.click(button("keepWriting"));
    expect(screen.getByRole("textbox")).toHaveValue("Saved rules!");
    await userEvent.click(button("cancel"));
    await userEvent.click(button("discard"));
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
    expect(store.size).toBe(0);
  });

  it("lets the built-in text be saved as it is", async () => {
    await open({ isDefault: true });
    await userEvent.click(button("edit"));
    expect(button("save")).toBeEnabled();
  });
});
