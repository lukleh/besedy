import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCatalogCapability } from "@/lib/access/capabilities";
import { getSpravaPageIds, requireAnySpravaPage, requireSpravaPage } from "@/lib/access/require-sprava-page";
import { ALL_SPRAVA_PAGE_IDS, spravaEntry } from "@/lib/access/sprava-pages";
import { grantForRole } from "@/lib/policy/catalog-permissions";

const mocks = vi.hoisted(() => ({ session: vi.fn(), admin: vi.fn(), catalog: vi.fn(), archive: vi.fn() }));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/lib/db", () => ({ default: {} }));
vi.mock("@/lib/auth/session", () => ({ getSession: mocks.session }));
vi.mock("@/lib/archive", async (original) => ({
  ...(await original<typeof import("@/lib/archive")>()),
  requireArchive: mocks.archive,
}));
vi.mock("@/lib/access/capabilities", async (original) => ({
  ...(await original<typeof import("@/lib/access/capabilities")>()),
  getAdminCapability: mocks.admin,
  getCatalogCapability: mocks.catalog,
}));

/** Signs in somebody with a real grant, so the answer comes from the real policy. */
function signIn(role: Parameters<typeof grantForRole>[0], extras: string[] = [], canEnterPortal = true) {
  const grant = grantForRole(role);
  mocks.catalog.mockResolvedValue(
    buildCatalogCapability(
      { userId: "u1", isAuthenticated: true, userStatus: "ACTIVE", canEnterPortal },
      "c1",
      true,
      { ...grant, extras } as typeof grant,
      role === "catalog_admin"
    )
  );
}

describe("administration pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.session.mockResolvedValue({ user: { id: "u1" } });
    mocks.admin.mockResolvedValue({ canAccessAdmin: false });
    mocks.archive.mockResolvedValue({ id: "c1", label: null });
  });

  it.each([
    ["listener", []],
    ["reader", []],
    ["corrector", []],
    ["host", ["people", "corrections", "catalog"]],
    ["curator", ["overview", "ingest", "corrections", "lookups", "catalog"]],
    ["catalog_admin", ["overview", "people", "ingest", "corrections", "lookups", "catalog"]],
  ] as const)("a %s opens %j", async (role, pages) => {
    signIn(role);
    expect(await getSpravaPageIds("u1")).toEqual(pages);
  });

  it("opens the transcript download to a reader who was given it", async () => {
    signIn("reader", ["bulk_export_transcripts"]);
    const pages = await getSpravaPageIds("u1");
    expect(pages).toEqual(["catalog"]);
    expect(spravaEntry(pages)).toEqual({ href: "/admin/catalog", titleKey: "nav.transcriptExport" });
    signIn("reader", ["download_audio", "browse_recordings"]);
    expect(await getSpravaPageIds("u1")).toEqual([]);
  });

  it("opens nothing to a host who may not enter the site", async () => {
    signIn("host", [], false);
    expect(await getSpravaPageIds("u1")).toEqual([]);
  });

  it("opens everything to a system administrator, also without a catalog", async () => {
    mocks.admin.mockResolvedValue({ canAccessAdmin: true });
    mocks.archive.mockRejectedValue(new Error("no catalog"));
    expect(await getSpravaPageIds("u1")).toEqual(ALL_SPRAVA_PAGE_IDS);
  });

  it("sends whoever may not open a page to the first one they may", async () => {
    signIn("host");
    await expect(requireSpravaPage("people")).resolves.toMatchObject({ userId: "u1" });
    await expect(requireSpravaPage("corrections")).resolves.toMatchObject({ userId: "u1" });
    await expect(requireSpravaPage("overview")).rejects.toThrow("NEXT_REDIRECT:/admin/people");
    await expect(requireSpravaPage("lookups")).rejects.toThrow("NEXT_REDIRECT:/admin/people");
  });

  it.each(["host", "curator", "catalog_admin"] as const)("does not open operations to a %s", async (role) => {
    signIn(role);
    await expect(requireSpravaPage("operations")).rejects.toThrow("NEXT_REDIRECT:/admin");
    mocks.admin.mockResolvedValue({ canAccessAdmin: true });
    await expect(requireSpravaPage("operations")).resolves.toMatchObject({ userId: "u1" });
  });

  it("keeps out everybody else", async () => {
    signIn("corrector");
    await expect(requireAnySpravaPage()).rejects.toThrow(/NEXT_REDIRECT:\/$/);
    mocks.session.mockResolvedValue(null);
    await expect(requireAnySpravaPage()).rejects.toThrow("NEXT_REDIRECT:/auth/signin");
  });

  it("names the link after the page when there is only one", () => {
    expect(spravaEntry([])).toBeNull();
    expect(spravaEntry(["people"])).toEqual({ href: "/admin/people", titleKey: "nav.people" });
    expect(spravaEntry(["people", "catalog"])).toEqual({ href: "/admin/people", titleKey: "title" });
    expect(spravaEntry(ALL_SPRAVA_PAGE_IDS)).toEqual({ href: "/admin", titleKey: "title" });
  });
});
