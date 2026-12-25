import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../../messages/en.json";
import { EventEditor } from "@/components/catalog/event-editor";
import { fetchJson } from "@/lib/api/fetch-json";

const toast = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/components/catalog/unassigned-recordings-table", () => ({
  UnassignedRecordingsTable: ({ entries }: { entries: Array<{ audioHash: string }> }) => (
    <ul>{entries.map((entry) => <li key={entry.audioHash}>{entry.audioHash}</li>)}</ul>
  ),
}));
vi.mock("@/lib/api/fetch-json", () => ({ fetchJson: vi.fn() }));

const EVENT_PATH = "/api/catalogs/c1/events/7";

/** Requests that change the event, as [method, body]. */
function changes() {
  return vi
    .mocked(fetchJson)
    .mock.calls.filter(([url, init]) => url === EVENT_PATH && init?.method)
    .map(([, init]) => [init!.method, init!.body && JSON.parse(String(init!.body))]);
}

async function openEditor(state: { released: boolean; releaseNotifies: boolean }) {
  vi.mocked(fetchJson).mockImplementation(async (url) => {
    if (url === EVENT_PATH) {
      return {
        id: 7,
        workflowGroupId: "c1",
        title: "Evening talk",
        location: { id: 1, name: "Praha" },
        dateYear: 2024,
        dateMonth: null,
        dateDay: null,
        sessionIndex: 1,
        sessionOrdinal: 1,
        sessionCount: 1,
        description: null,
        canRelease: true,
        recordings: [],
        ...state,
      };
    }
    if (String(url).includes("unassigned")) {
      const page = Number(new URL(String(url), "https://x.test").searchParams.get("page"));
      return {
        entries: [{ audioHash: `recording-of-page-${page}` }],
        pagination: { page, limit: 25, total: 30, totalPages: 2 },
      };
    }
    return [];
  });
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <EventEditor catalogId="c1" eventId={7} />
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
  await screen.findByRole("heading", { name: "Evening talk" });
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const clickInDialog = (name: string) =>
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name }));

describe("EventEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes only after the question is confirmed", async () => {
    await openEditor({ released: true, releaseNotifies: false });

    click("Delete");
    clickInDialog("Cancel");
    expect(changes()).toEqual([]);

    click("Delete");
    clickInDialog("Delete");
    await waitFor(() => expect(changes()).toEqual([["DELETE", undefined]]));
  });

  it("reaches the unassigned recordings after the first 25", async () => {
    await openEditor({ released: false, releaseNotifies: false });
    await screen.findByText("recording-of-page-1");

    click("Next");
    await screen.findByText("recording-of-page-2");
  });

  it("opens a page again that was empty before", async () => {
    await openEditor({ released: false, releaseNotifies: false });
    const respond = vi.mocked(fetchJson).getMockImplementation()!;
    let total = 26;
    vi.mocked(fetchJson).mockImplementation(async (url, init) => {
      if (!String(url).includes("unassigned")) return respond(url, init);
      const page = Number(new URL(String(url), "https://x.test").searchParams.get("page"));
      const totalPages = Math.ceil(total / 25);
      return {
        entries: page > totalPages ? [] : [{ audioHash: `recording-of-page-${page}` }],
        pagination: { page, limit: 25, total, totalPages },
      };
    });
    await screen.findByText("recording-of-page-1");
    click("Next");
    await screen.findByText("recording-of-page-2");

    // Another change to the event refreshes the list, now one page long.
    total = 25;
    click("Release");
    await screen.findByText("recording-of-page-1");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Next" })).toBeNull());

    total = 26;
    await waitFor(() => expect(screen.getByRole("button", { name: "Release" })).toBeEnabled());
    click("Release");
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByText("recording-of-page-2");
  });

  it("asks before the first release and says it was released", async () => {
    await openEditor({ released: false, releaseNotifies: true });

    click("Release");
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "Listeners will see it and be notified."
    );
    expect(changes()).toEqual([]);

    clickInDialog("Release");
    await waitFor(() => expect(changes()).toEqual([["PATCH", { released: true }]]));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: "Event released" }));
  });

  it.each([
    ["Release", { released: false, releaseNotifies: false }, "Event released"],
    ["Unrelease", { released: true, releaseNotifies: false }, "Event unreleased"],
  ])("does not ask again on %s of an already announced event", async (button, state, message) => {
    await openEditor(state);

    click(button);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(changes()).toEqual([["PATCH", { released: !state.released }]]));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: message }));
  });
});
