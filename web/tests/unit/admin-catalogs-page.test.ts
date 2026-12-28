import { beforeEach, describe, expect, it, vi } from "vitest";
import CatalogsPage from "@/app/(app)/admin/catalogs/page";
const mocks = vi.hoisted(() => ({ admin: vi.fn(), archive: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`NEXT_REDIRECT:${url}`); } }));
vi.mock("@/lib/access/require-sprava-page", () => ({ requireSpravaPage: mocks.admin }));
vi.mock("@/lib/archive", () => ({ requireArchive: mocks.archive }));
const open = (query = {}) => CatalogsPage({ searchParams: Promise.resolve(query) });
describe("catalog management entry", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.admin.mockResolvedValue({}); mocks.archive.mockResolvedValue({ id: "bound" }); });
  it("opens catalog management directly without a catalog-selection screen", async () => {
    await expect(open()).rejects.toThrow("NEXT_REDIRECT:/catalog/bound/settings");
  });
  it("keeps the way back to where it was opened, but only inside the app", async () => {
    await expect(open({ backTo: "/catalog/bound/event/7" })).rejects.toThrow("/settings?backTo=%2Fcatalog%2Fbound%2Fevent%2F7");
    await expect(open({ backTo: "https://example.com" })).rejects.toThrow(/settings$/);
  });
  it("checks access before resolving the catalog", async () => {
    mocks.admin.mockRejectedValue(new Error("Denied"));
    await expect(open()).rejects.toThrow("Denied");
    expect(mocks.archive).not.toHaveBeenCalled();
  });
});
