import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AdminLayout from "@/app/(app)/admin/layout";
import { ALL_SPRAVA_PAGE_IDS, type SpravaPageId } from "@/lib/access/sprava-pages";

const mocks = vi.hoisted(() => ({ access: vi.fn(), path: "" }));

vi.mock("@/lib/access/require-sprava-page", () => ({ requireAnySpravaPage: mocks.access }));
vi.mock("next/navigation", () => ({ usePathname: () => mocks.path }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined }) }));

async function show(pageIds: SpravaPageId[]) {
  mocks.access.mockResolvedValue({ userId: "u1", pageIds });
  render(await AdminLayout({ children: <p>the page</p> }));
  expect(screen.getByText("the page")).toBeInTheDocument();
}

describe("AdminLayout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.path = "/admin/people";
  });

  it.each([
    ["/admin", "/admin"],
    ["/admin/people", "/admin/people"],
    ["/admin/operations", "/admin/operations"],
    // One entry of the history belongs to Operations.
    ["/admin/audit/log-1", "/admin/operations"],
  ])("marks at %s only the page it belongs to", async (path, marked) => {
    mocks.path = path;
    await show(ALL_SPRAVA_PAGE_IDS);
    const current = screen
      .getByRole("navigation", { name: "title" })
      .querySelectorAll('[aria-current="page"]');
    expect([...current].map((link) => link.getAttribute("href"))).toEqual([marked]);
  });

  it("lists the pages a person may open, and no others", async () => {
    await show(["people", "catalog"]);
    const menu = screen.getByRole("navigation", { name: "title" });
    expect([...menu.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "/admin/people",
      "/admin/catalog",
    ]);
    // Nothing else on the page leads elsewhere either, such as the path above it.
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("lists everything to a system administrator", async () => {
    await show(ALL_SPRAVA_PAGE_IDS);
    expect(
      screen.getByRole("navigation", { name: "title" }).querySelectorAll("a")
    ).toHaveLength(ALL_SPRAVA_PAGE_IDS.length);
  });

  it("shows no menu to a person with a single page", async () => {
    await show(["people"]);
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("does not render for somebody who is turned away", async () => {
    mocks.access.mockRejectedValue(new Error("NEXT_REDIRECT:/"));
    await expect(AdminLayout({ children: null })).rejects.toThrow("NEXT_REDIRECT:/");
  });
});
