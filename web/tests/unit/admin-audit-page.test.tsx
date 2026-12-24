import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AuditPage from "@/app/(app)/admin/audit/page";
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

/** Opens the page and returns the action its log requests were filtered by. */
async function openPage(search: string) {
  mocks.search = search;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <AuditPage />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const logRequests = () =>
    mocks.fetchJson.mock.calls
      .map(([url]) => new URL(url, "http://localhost"))
      .filter((url) => url.pathname === "/api/admin/audit");
  await waitFor(() => expect(logRequests()).not.toHaveLength(0));
  return logRequests().map((url) => url.searchParams.get("action"));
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
      expect(await openPage(`action=${action}`)).toEqual([action]);
      expect(
        screen.getByRole("combobox", { name: en.admin.audit.filters.action })
      ).toHaveTextContent(action);
    }
  );

  it.each(["", "action=NOT_AN_ACTION"])(
    "opens the whole log for the query %j",
    async (search) => {
      expect(await openPage(search)).toEqual([null]);
    }
  );
});
