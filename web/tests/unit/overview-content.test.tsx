import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverviewContent } from "@/app/(app)/admin/overview-content";
import { fetchJson } from "@/lib/api/fetch-json";
import { formatDayAndTime } from "@/lib/date-format";
import type { SpravaOverview } from "@/lib/sprava-overview-types";
import messages from "../../messages/cs.json";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/api/fetch-json", async (original) => ({
  ...(await original<typeof import("@/lib/api/fetch-json")>()),
  fetchJson: vi.fn(),
}));

const listeners = Array.from({ length: 12 }, (_, index) => ({
  week: `2026-${index < 4 ? "10" : "11"}-${String(10 + index)}`,
  people: index,
}));

function show(answer: SpravaOverview | Error) {
  vi.mocked(fetchJson).mockImplementation(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="cs" messages={messages} timeZone="Europe/Prague">
        <OverviewContent catalogId="c1" viewer={{ userId: "u1", isAdmin: false, isSuperadmin: false }} />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  return { ...view, client };
}

describe("overview", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => onlineManager.setOnline(true));

  it("says that nothing waits only after an answer that says so", async () => {
    show({ todo: [], listeners });
    expect(screen.queryByText("Nic nečeká")).not.toBeInTheDocument();
    expect(await screen.findByText("Nic nečeká")).toBeInTheDocument();
    expect(screen.getByText(/^Zkontrolováno dnes /)).toBeInTheDocument();
  });

  it("does not claim that all is well when it could not be loaded", async () => {
    show(new Error("down"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nevíme, jestli něco čeká.");
    expect(screen.queryByText("Nic nečeká")).not.toBeInTheDocument();
    expect(screen.queryByText("Kolik lidí poslouchá")).not.toBeInTheDocument();
  });

  it("drops an older answer when the next one fails", async () => {
    const { client } = show({ todo: [], listeners });
    await screen.findByText("Nic nečeká");
    vi.mocked(fetchJson).mockRejectedValue(new Error("down"));
    await client.refetchQueries();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Nic nečeká")).not.toBeInTheDocument();
  });

  it("drops an older answer offline too, and says so when it opens offline", async () => {
    const { client, unmount } = show({ todo: [], listeners });
    await screen.findByText("Nic nečeká");
    act(() => onlineManager.setOnline(false));
    act(() => void client.invalidateQueries());
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Nic nečeká")).not.toBeInTheDocument();
    unmount();

    show({ todo: [], listeners });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("can try again when the people for a refused sign-in do not load", async () => {
    const at = new Date().toISOString();
    show({ todo: [{ kind: "refusedSignIn", email: "jana@example.com", at }], listeners });
    const add = await screen.findByRole("button", { name: "Přidat člověka" });
    vi.mocked(fetchJson).mockRejectedValue(new Error("down"));
    await userEvent.click(add);
    const retry = await screen.findByRole("button", { name: "Zkusit znovu" }, { timeout: 10_000 });
    const calls = vi.mocked(fetchJson).mock.calls.length;
    await userEvent.click(retry);
    expect(vi.mocked(fetchJson).mock.calls.length).toBeGreaterThan(calls);
  }, 15_000);

  it("names what waits and leads to where it is done", async () => {
    const brno = { locationName: "Brno", dateYear: 2026, dateMonth: 11, dateDay: 3 };
    show({
      todo: [
        { kind: "readyTranscripts", count: 5, first: [brno] },
        { kind: "unassignedRecordings", count: 2 },
        { kind: "refusedSignIn", email: "jana@example.com", at: new Date().toISOString() },
      ],
      listeners,
    });
    expect(await screen.findByText("5 přepisů čeká na zveřejnění")).toBeInTheDocument();
    expect(screen.getByText(/^Brno .*a 4 další$/)).toBeInTheDocument();
    expect(screen.getByText("2 nahrávky nemají událost")).toBeInTheDocument();
    expect(screen.getByText(/^jana@example.com · dnes /)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Zobrazit přepisy" })).toHaveAttribute(
      "href",
      "/catalog/c1/correction?tab=to_publish"
    );
  });

  it("shows the same weeks as a table", async () => {
    show({ todo: [], listeners });
    await userEvent.click(await screen.findByRole("button", { name: "Zobrazit jako tabulku" }));
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(12);
    expect(rows[11]).toHaveTextContent("(tento týden)11");
  });
});

describe("formatDayAndTime", () => {
  const now = new Date(2026, 11, 28, 0, 30);
  it.each([
    [new Date(2026, 11, 28, 0, 5), "dnes 0:05"],
    [new Date(2026, 11, 27, 23, 59), "včera 23:59"],
    [new Date(2026, 11, 26, 9, 4), "26. 12. 2026 9:04"],
  ])("%s", (date, text) => {
    expect(formatDayAndTime(date, "cs", now).replace(/\u00a0/g, " ")).toBe(text);
  });
});
