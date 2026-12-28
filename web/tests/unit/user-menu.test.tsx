import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { UserMenu } from "@/components/auth/user-menu";

const access = vi.hoisted(() => ({ canAccessSettings: true, canViewCorrectionOverview: false }));

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@/lib/auth/client", () => ({ signOutAndRedirect: vi.fn() }));
vi.mock("@/contexts/service-worker-context", () => ({
  useServiceWorker: () => ({ updateAvailable: false }),
}));
vi.mock("@/contexts/session-context", () => ({
  useSession: () => ({ session: { user: { id: "u1", name: "Curator" } }, isPending: false }),
}));
vi.mock("@/hooks/use-admin-status", () => ({ useAdminStatus: () => ({ canAccessAdmin: false }) }));
vi.mock("@/hooks/use-archive", () => ({ useArchive: () => ({ data: { id: "c1" } }) }));
vi.mock("@/hooks/use-catalog-access-summary", () => ({
  useCatalogAccessSummary: () => ({ data: access }),
}));
vi.mock("@/hooks/use-catalog-route-state", () => ({
  useCatalogRouteState: () => ({ isAuthPage: false }),
}));
vi.mock("@/hooks/use-return-href", () => ({ useReturnHref: (href: string) => href }));
vi.mock("@/components/user-menu/theme-menu-item", () => ({ ThemeMenuItem: () => null }));
vi.mock("@/components/user-menu/language-menu-item", () => ({ LanguageMenuItem: () => null }));
vi.mock("@/components/user-menu/text-size-menu-item", () => ({ TextSizeMenuItem: () => null }));
vi.mock("@/components/user-menu/install-menu-item", () => ({ InstallMenuItem: () => null }));
vi.mock("@/components/ui/responsive-menu", async () => {
  const Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    ResponsiveMenu: Box,
    ResponsiveMenuContent: Box,
    ResponsiveMenuItem: Box,
    ResponsiveMenuLabel: Box,
    ResponsiveMenuSeparator: () => null,
    ResponsiveMenuTrigger: Box,
    useResponsiveMenu: () => ({ renderMode: "mobile" }),
  };
});

it("offers Manage catalog on phones to people who can open it, and to nobody else", () => {
  const { rerender } = render(<UserMenu />);
  expect(screen.getByRole("link", { name: "nav.catalogSettings" })).toHaveAttribute(
    "href",
    "/catalog/c1/settings"
  );

  access.canAccessSettings = false;
  rerender(<UserMenu />);
  expect(screen.queryByRole("link", { name: "nav.catalogSettings" })).not.toBeInTheDocument();
});

it("offers the transcript checking overview on phones to people who check", () => {
  access.canAccessSettings = false;
  access.canViewCorrectionOverview = true;
  const { rerender } = render(<UserMenu />);
  expect(screen.getByRole("link", { name: "nav.correction" })).toHaveAttribute(
    "href",
    "/catalog/c1/correction"
  );

  access.canViewCorrectionOverview = false;
  rerender(<UserMenu />);
  expect(screen.queryByRole("link", { name: "nav.correction" })).not.toBeInTheDocument();
});
