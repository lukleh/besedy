import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AuditContent from "@/app/(app)/admin/audit/audit-content";
import en from "../../messages/en.json";

const mocks = vi.hoisted(() => ({ fetchJson: vi.fn(), search: "" }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("@/hooks/use-admin-status", () => ({
  useAdminStatus: () => ({ canAccessAdmin: true }),
}));
vi.mock("@/hooks/use-media-query", () => ({ useIsDesktop: () => true }));
vi.mock("@/lib/api/fetch-json", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/fetch-json")>()),
  fetchJson: mocks.fetchJson,
}));

const tree = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <NextIntlClientProvider locale="en" messages={en}>
      <AuditContent />
    </NextIntlClientProvider>
  </QueryClientProvider>
);

/** The action each log request so far was filtered by. */
const requestedActions = () =>
  mocks.fetchJson.mock.calls
    .map(([url]) => new URL(url, "http://localhost"))
    .filter((url) => url.pathname === "/api/admin/audit")
    .map((url) => url.searchParams.get("action"));

/** Opens the page and returns the action its log requests were filtered by. */
async function openPage(search: string) {
  mocks.search = search;
  const client = new QueryClient();
  const view = render(tree(client));
  await waitFor(() => expect(requestedActions()).not.toHaveLength(0));
  return {
    actions: requestedActions(),
    /** Follows a link to the same page with another query. */
    follow: (nextSearch: string) => {
      mocks.search = nextSearch;
      view.rerender(tree(client));
    },
  };
}

describe("audit log opened from a link", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchJson.mockImplementation(async (url: string) =>
      url.startsWith("/api/admin/audit?")
        ? { logs: [], pagination: { total: 0 } }
        : []
    );
  });

  it.each(["LOGIN_FAILED", "ACCESS_DENIED"])(
    "starts filtered by the %s action the dashboard links to",
    async (action) => {
      expect((await openPage(`action=${action}`)).actions).toEqual([action]);
      expect(
        screen.getByRole("combobox", { name: en.admin.audit.filters.action })
      ).toHaveTextContent(action);
    }
  );

  it.each(["", "action=NOT_AN_ACTION"])(
    "opens the whole log for the query %j",
    async (search) => {
      expect((await openPage(search)).actions).toEqual([null]);
    }
  );

  it("shows the whole log again when the menu links to it without an action", async () => {
    const { follow } = await openPage("action=LOGIN_FAILED");
    follow("");
    await waitFor(() => expect(requestedActions()).toEqual(["LOGIN_FAILED", null]));
    expect(
      screen.getByRole("combobox", { name: en.admin.audit.filters.action })
    ).toHaveTextContent(en.admin.audit.filters.allActions);
  });
});
