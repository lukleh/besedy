import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorsTab } from "@/app/(app)/admin/operations/errors-tab";
import { AiTab } from "@/app/(app)/admin/operations/ai-tab";
import { HistoryTab } from "@/app/(app)/admin/operations/history-tab";
import OperationsPage from "@/app/(app)/admin/operations/page";
import { AuditAction } from "@/generated/prisma/enums";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import cs from "../../messages/cs.json";
import en from "../../messages/en.json";

const mocks = vi.hoisted(() => ({ fetchJson: vi.fn() }));

vi.mock("@/lib/access/require-sprava-page", () => ({ requireSpravaPage: vi.fn() }));
vi.mock("@/lib/web-update/version-share", () => ({ getWebVersionShare: vi.fn() }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("@/hooks/use-media-query", () => ({ useIsDesktop: () => true }));
vi.mock("@/lib/api/fetch-json", async (original) => ({
  ...(await original<typeof import("@/lib/api/fetch-json")>()),
  fetchJson: mocks.fetchJson,
}));

function show(tab: React.ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NextIntlClientProvider locale="cs" messages={cs}>
        {tab}
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

const marie = { id: "marie", name: "Marie Nová", email: "marie@example.com", image: null };

let nextId = 0;
const entry = (action: AuditAction, at: string, more: Record<string, unknown> = {}) => ({
  id: `log-${++nextId}`,
  action,
  resource: "x",
  createdAt: new Date(at).toISOString(),
  userId: marie.id,
  user: marie,
  actor: { kind: "user" },
  details: null,
  subject: {},
  ...more,
});

beforeEach(() => {
  vi.clearAllMocks();
  nextId = 0;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T12:00:00") });
});
afterEach(() => vi.useRealTimers());

describe("Operations", () => {
  it("is guarded by its own page and opens the history unless another tab is named", async () => {
    for (const [tab, active] of [[undefined, "history"], ["ai", "ai"], ["nonsense", "history"]]) {
      const page = await OperationsPage({ searchParams: Promise.resolve({ tab }) });
      const { container, unmount } = show(page);
      expect(container.querySelector('[aria-current="page"]')).toHaveAttribute(
        "href",
        `/admin/operations?tab=${active}`
      );
      unmount();
    }
    expect(requireSpravaPage).toHaveBeenCalledWith("operations");
  });
});

describe("history of changes", () => {
  const load = (logs: unknown[], hasMore = false) => mocks.fetchJson.mockResolvedValue({ logs, hasMore });

  it("tells who did what to whom, by day, and leads to the whole entry", async () => {
    load([
      entry("CATALOG_ACCESS_GRANTED", "2026-12-28T09:12:00", {
        details: { role: "reader" },
        subject: { person: "Jana Dvořáková" },
      }),
      entry("CATALOG_ACCESS_UPDATED", "2026-12-27T16:48:00", {
        details: { role: "corrector", previousRole: "reader", newRole: "corrector" },
        subject: { person: "Eva Malá" },
      }),
      entry("CATALOG_ACCESS_UPDATED", "2026-12-21T16:40:00", {
        details: { role: "reader", previousRole: "reader", newRole: "reader" },
        subject: { person: "Karel Dlouhý" },
      }),
      entry("RECORDING_INGEST_REQUESTED", "2026-12-21T10:00:00", {
        subject: { place: { name: "Plzeň", year: 2026, month: 12, day: 14 }, text: "a.wav", uploadFailed: true },
      }),
    ]);
    show(<HistoryTab />);

    expect((await screen.findAllByRole("heading")).map((day) => day.textContent)).toEqual([
      "dnes",
      "včera",
      "21. 12. 2026",
    ]);
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([1, 2, 3, 4].map((id) => `/admin/audit/log-${id}`));
    expect(links[0]).toHaveTextContent("9:12Marie Nová · přidání člověkaJana Dvořáková · Čtenář");
    expect(links[1]).toHaveTextContent("změna roleEva Malá · Čtenář → Kontrolor přepisů");
    // A changed note is not a changed role.
    expect(links[2]).toHaveTextContent(/úprava přístupuKarel Dlouhý$/);
    expect(links[3]).toHaveTextContent("Plzeň 14. 12. 2026 · nepodařilo se");
  });

  it("names refused sign-ins, deleted accounts and roles that are gone", async () => {
    load([
      entry("LOGIN_FAILED", "2026-12-28T08:15:00", {
        user: null,
        actor: { kind: "anonymous" },
        details: { reason: "not_authorized" },
        subject: { person: "petr@example.com" },
      }),
      entry("CATALOG_ACCESS_GRANTED", "2026-12-28T08:00:00", {
        user: null,
        details: { role: "editor", restored: true },
        subject: { person: "Jana" },
      }),
      entry("USER_UNBLOCKED", "2026-12-28T07:00:00", { subject: { isDeletedPerson: true } }),
    ]);
    show(<HistoryTab />);
    const [refused, restored, unblocked] = await screen.findAllByRole("link");
    expect(refused).toHaveTextContent("Odmítnuté přihlášení petr@example.comTento e-mail neměl přístup");
    expect(restored).toHaveTextContent("Smazaný účet · vrácení přístupuJana · editor");
    expect(unblocked).toHaveTextContent(/Smazaný účet$/);
  });

  it("puts covers uploaded in a row by one person on one row that opens to all of them", async () => {
    load([
      entry("EVENT_ARTWORK_CREATED", "2026-12-27T17:20:00"),
      entry("EVENT_ARTWORK_CREATED", "2026-12-27T17:05:00"),
      entry("EVENT_ARTWORK_CREATED", "2026-12-27T17:00:00", { userId: "eva", user: { ...marie, name: "Eva" } }),
    ]);
    show(<HistoryTab />);
    const group = (await screen.findByText(/nahrání 2 obálek událostí/)).closest("details")!;
    expect(group.querySelector("summary")).toHaveTextContent("17:05 až 17:20");
    expect(within(group).getAllByRole("link", { hidden: true })).toHaveLength(2);
    expect(screen.getByText("Eva").closest("a")).toHaveAttribute("href", "/admin/audit/log-3");
  });

  it("goes on from the last entry shown and searches on the server", async () => {
    load([entry("CATALOG_UPDATED", "2026-12-28T09:00:00")], true);
    show(<HistoryTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Zobrazit starší" }));
    await waitFor(() =>
      expect(mocks.fetchJson).toHaveBeenLastCalledWith("/api/admin/audit?before=log-1", expect.anything())
    );
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: " Plzeň " } });
    await waitFor(() =>
      expect(mocks.fetchJson).toHaveBeenLastCalledWith("/api/admin/audit?q=Plze%C5%88", expect.anything())
    );
  });

  it("does not pass a failure off as an empty history", async () => {
    mocks.fetchJson.mockRejectedValue(new Error("down"));
    show(<HistoryTab />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(cs.operations.history.empty)).not.toBeInTheDocument();
  });

  it.each([["cs", cs], ["en", en]] as const)("has a name for every recorded action (%s)", (_, messages) => {
    expect(Object.keys(messages.operations.history.actions)).toEqual(
      expect.arrayContaining(Object.values(AuditAction))
    );
  });
});

describe("errors in the app", () => {
  it("shows where, how often and for whom, and opens to the stack trace", async () => {
    mocks.fetchJson.mockResolvedValue({
      hasMore: false,
      errors: [
        {
          message: "x is not a function",
          digest: null,
          times: 14,
          people: 2,
          lastAt: new Date("2026-12-28T07:50:00").toISOString(),
          path: "/catalog/c1/event/12",
          stack: "at Event (chunk.js:1)",
          versionFrom: new Date("2026-12-21T10:00:00").toISOString(),
        },
        {
          message: "Load failed",
          digest: null,
          times: 1,
          people: 0,
          lastAt: new Date("2026-12-20T07:50:00").toISOString(),
          path: "/bookmarks",
          stack: null,
          versionFrom: null,
        },
      ],
    });
    show(<ErrorsTab />);

    const [first, second] = await screen.findAllByRole("button");
    expect(first).toHaveTextContent("Událost · verze z 21. 12.");
    expect(first).toHaveTextContent("2 lidé, 14× · dnes 7:50");
    expect(second).toHaveTextContent("bez přihlášení, 1× · 20. 12.");
    expect(second).toHaveTextContent("/bookmarks");

    expect(screen.getByText("at Event (chunk.js:1)")).not.toBeVisible();
    fireEvent.click(first);
    expect(first).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("at Event (chunk.js:1)")).toBeVisible();
    expect(screen.getByText("Adresa: /catalog/c1/event/12")).toBeVisible();
    expect(screen.queryByText(/^Zobrazeno je/)).not.toBeInTheDocument();
  });

  it("says when there are more errors than it shows", async () => {
    const error = { digest: null, times: 1, people: 1, path: null, stack: null, versionFrom: null };
    mocks.fetchJson.mockResolvedValue({
      hasMore: true,
      errors: Array.from({ length: 100 }, (_, number) => ({
        ...error,
        message: `Error ${number}`,
        lastAt: new Date("2026-12-28T07:50:00").toISOString(),
      })),
    });
    show(<ErrorsTab />);
    expect(await screen.findByText("Zobrazeno je 100 naposledy viděných chyb.")).toBeInTheDocument();
  });
});

describe("AI connections", () => {
  it("shows who asks, from where, how often and how many times it failed", async () => {
    const usage = { userId: "eva", person: "Eva Malá", client: "Claude", calls: 212, errors: 0 };
    mocks.fetchJson.mockResolvedValue({
      usage: [
        { ...usage, lastUsedAt: new Date("2026-12-28T08:30:00").toISOString() },
        {
          userId: "gone",
          person: null,
          client: null,
          calls: 9,
          errors: 3,
          lastUsedAt: new Date("2026-12-27T08:30:00").toISOString(),
        },
      ],
    });
    show(<AiTab />);
    const [, eva, gone] = await screen.findAllByRole("row");
    expect(within(eva).getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "Claude",
      "212×",
      "Bez chyb",
      "dnes 8:30",
    ]);
    expect(within(gone).getByRole("rowheader")).toHaveTextContent("Smazaný účet");
    expect(within(gone).getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "Neznámá aplikace",
      "9×",
      "3 chyby",
      "včera",
    ]);
  });
});
