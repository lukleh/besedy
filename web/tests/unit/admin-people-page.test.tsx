import { beforeEach, expect, it, vi } from "vitest";
import PeoplePage from "@/app/(app)/admin/people/page";

const mocks = vi.hoisted(() => ({ admin: vi.fn() }));
vi.mock("@/lib/access/require-sprava-page", () => ({
  requireSpravaPage: vi.fn().mockResolvedValue({ userId: "u1" }),
}));
vi.mock("@/lib/archive", () => ({ requireArchive: vi.fn().mockResolvedValue({ id: "c1" }) }));
vi.mock("@/lib/access/capabilities", () => ({ getAdminCapability: mocks.admin }));

beforeEach(() => vi.clearAllMocks());

/** The rights come from the server, so the page of a host never asks for accounts. */
it.each([
  ["host or catalog administrator", { canAccessAdmin: false, isSuperadmin: false }, false, false],
  ["system administrator", { canAccessAdmin: true, isSuperadmin: false }, true, false],
  ["superadmin", { canAccessAdmin: true, isSuperadmin: true }, true, true],
])("passes on the rights of a %s", async (_who, capability, isAdmin, isSuperadmin) => {
  mocks.admin.mockResolvedValue(capability);
  const page = await PeoplePage();
  expect(mocks.admin).toHaveBeenCalledWith("u1");
  expect(page.props).toEqual({ catalogId: "c1", viewer: { userId: "u1", isAdmin, isSuperadmin } });
});
