import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAdminStatus } from "@/hooks/use-admin-status";

vi.mock("@/contexts/session-context", () => ({
  useSession: () => ({ session: { user: { id: "u1" } }, isPending: false }),
}));

afterEach(() => vi.unstubAllGlobals());

it("keeps the pages it knows when a newer server names one it does not", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        isSuperadmin: false,
        isAdmin: false,
        canAccessAdmin: false,
        spravaPages: ["people", "added-later"],
      })
    )
  );
  const client = new QueryClient();
  const { result } = renderHook(() => useAdminStatus(), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });

  await waitFor(() => expect(result.current.spravaPages).toEqual(["people"]));
});
