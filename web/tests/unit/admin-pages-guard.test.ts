import { globSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { requireAdminPageAccess } from "@/lib/access/require-admin-page";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";

vi.mock("@/lib/access/require-admin-page", () => ({ requireAdminPageAccess: vi.fn() }));
vi.mock("@/lib/access/require-sprava-page", () => ({ requireSpravaPage: vi.fn() }));

const pages = globSync("src/app/(app)/admin/**/page.{ts,tsx,js,jsx}");

/**
 * The layout checks too, but Next.js can render a page without running its
 * layout again, so every page has to answer for itself.
 */
describe("admin pages", () => {
  it("are found", () => {
    expect(pages.length).toBeGreaterThan(10);
  });

  it.each(pages)("%s turns away a person without access before anything else", async (path) => {
    vi.mocked(requireAdminPageAccess).mockRejectedValue(new Error("turned away"));
    vi.mocked(requireSpravaPage).mockRejectedValue(new Error("turned away"));
    const { default: Page } = await import(/* @vite-ignore */ `../../${path}`);
    await expect(
      Page({ params: Promise.resolve({ id: "x" }), searchParams: Promise.resolve({}) })
    ).rejects.toThrow("turned away");
  });
});
