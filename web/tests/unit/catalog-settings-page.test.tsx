import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CatalogSettingsPage from "@/app/(app)/catalog/[catalogId]/settings/page";
import type { CatalogSettingsCards } from "@/lib/catalog/settings-cards";
import { grantForRole } from "@/lib/policy/catalog-permissions";

const mocks = vi.hoisted(() => ({
  redirectMock: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  notFoundMock: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  requireCatalogPageAccessMock: vi.fn(),
  findActiveCatalogMock: vi.fn(),
  getAdminCapabilityMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirectMock,
  notFound: mocks.notFoundMock,
}));

vi.mock("@/lib/access/catalog-page-access", () => ({
  requireCatalogPageAccess: mocks.requireCatalogPageAccessMock,
}));

vi.mock("@/lib/access/capabilities", () => ({
  getAdminCapability: mocks.getAdminCapabilityMock,
}));

vi.mock("@/lib/catalog/resolve-group", () => ({
  findActiveCatalog: mocks.findActiveCatalogMock,
}));

vi.mock(
  "@/app/(app)/catalog/[catalogId]/settings/catalog-settings-content",
  () => ({
    default: ({
      catalogId,
      cards,
      canEditPathsAndFlags,
      skipCatalogValidation,
    }: {
      catalogId: string;
      cards: CatalogSettingsCards;
      canEditPathsAndFlags?: boolean;
      skipCatalogValidation?: boolean;
    }) => (
      <div
        data-testid="catalog-settings-content"
        data-catalog-id={catalogId}
        data-cards={Object.entries(cards)
          .filter(([, visible]) => visible)
          .map(([name]) => name)
          .sort()
          .join(",")}
        data-skip-catalog-validation={String(skipCatalogValidation ?? false)}
        data-can-edit-paths-and-flags={String(canEditPathsAndFlags ?? false)}
      />
    ),
  })
);

describe("CatalogSettingsPage", () => {
  const catalogId = "catalog-1";

  const capability = (overrides: Record<string, boolean>, canEditEvents: boolean) => ({
    catalogExists: true,
    canEnterPortal: true,
    isCatalogAdmin: false,
    catalogGrant: grantForRole(canEditEvents ? "curator" : "listener"),
    hasAccess: true,
    canBulkExportTranscripts: false,
    canViewTranscripts: false,
    canManageCatalogConfiguration: false,
    canManageAccess: false,
    canEditCorrectionGuide: false,
    canManageLookups: false,
    ...overrides,
  });

  const withCapability = (overrides: Record<string, boolean>, canEditEvents = false) => {
    mocks.requireCatalogPageAccessMock.mockResolvedValue({
      userId: "owner-1",
      capability: capability(overrides, canEditEvents),
    });
  };

  const renderPage = async () => {
    render(await CatalogSettingsPage({ params: Promise.resolve({ catalogId }) }));
    return screen.getByTestId("catalog-settings-content");
  };

  beforeEach(() => {
    vi.clearAllMocks();
    withCapability(
      {
        canBulkExportTranscripts: true,
        canViewTranscripts: true,
        canManageCatalogConfiguration: true,
        canManageAccess: true,
        canEditCorrectionGuide: true,
        canManageLookups: true,
      },
      true
    );
    mocks.findActiveCatalogMock.mockResolvedValue({ id: catalogId, isActive: true });
    mocks.getAdminCapabilityMock.mockResolvedValue({ canAccessAdmin: false });
  });

  it("redirects unauthenticated users to sign-in", async () => {
    mocks.requireCatalogPageAccessMock.mockImplementation(() => {
      throw new Error("NEXT_REDIRECT:/auth/signin");
    });

    await expect(
      CatalogSettingsPage({
        params: Promise.resolve({ catalogId }),
      })
    ).rejects.toThrow("NEXT_REDIRECT:/auth/signin");
  });

  it("returns not found when the catalog is unavailable", async () => {
    mocks.requireCatalogPageAccessMock.mockImplementation(() => {
      throw new Error("NEXT_NOT_FOUND");
    });

    await expect(
      CatalogSettingsPage({
        params: Promise.resolve({ catalogId }),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("redirects back to the catalog when no card is visible", async () => {
    withCapability({});

    await expect(
      CatalogSettingsPage({
        params: Promise.resolve({ catalogId }),
      })
    ).rejects.toThrow(`NEXT_REDIRECT:/catalog/${catalogId}`);
  });

  it("renders the client settings workspace after the server access check", async () => {
    const content = await renderPage();

    expect(content).toHaveAttribute("data-catalog-id", catalogId);
    expect(content).toHaveAttribute("data-skip-catalog-validation", "true");
    expect(mocks.requireCatalogPageAccessMock).toHaveBeenCalledWith(catalogId, {
      activeCatalogOnly: false,
    });
    expect(content).toHaveAttribute(
      "data-cards",
      "access,configuration,correctionGuide,eventHealth,lookups,transcriptExports"
    );
  });

  // Each card is its own permission, so any one of them is enough to open the
  // page, and the page hands the client exactly the cards that one permits.
  const singleCardCases: Array<{
    name: string;
    capability: Record<string, boolean>;
    events: boolean;
    cards: string;
  }> = [
    {
      name: "transcript exports",
      capability: { canBulkExportTranscripts: true },
      events: false,
      cards: "transcriptExports",
    },
    {
      name: "configuration",
      capability: { canManageCatalogConfiguration: true },
      events: false,
      cards: "configuration",
    },
    {
      name: "event health",
      capability: {},
      events: true,
      cards: "eventHealth",
    },
    {
      name: "correction guide",
      capability: { canEditCorrectionGuide: true },
      events: false,
      cards: "correctionGuide",
    },
    {
      name: "lookups",
      capability: { canManageLookups: true },
      events: false,
      cards: "lookups",
    },
  ];

  it("leaves the lookups card out for an inactive catalog, whose lookup routes answer 404", async () => {
    mocks.findActiveCatalogMock.mockResolvedValue(null);

    expect(await renderPage()).toHaveAttribute(
      "data-cards",
      "access,configuration,correctionGuide,eventHealth,transcriptExports"
    );
  });

  it.each(singleCardCases)("opens the page for $name alone", async ({ capability, events, cards }) => {
    withCapability(capability, events);

    expect(await renderPage()).toHaveAttribute("data-cards", cards);
  });

  it("follows people to their new page when nothing else is left here", async () => {
    withCapability({ canManageAccess: true });

    await expect(renderPage()).rejects.toThrow("NEXT_REDIRECT:/admin/people");
  });

  it("keeps paths and flags read-only for a catalog administrator", async () => {
    expect(await renderPage()).toHaveAttribute(
      "data-can-edit-paths-and-flags",
      "false"
    );
    expect(mocks.getAdminCapabilityMock).toHaveBeenCalledWith("owner-1");
  });

  it("lets a system admin edit paths and flags", async () => {
    mocks.getAdminCapabilityMock.mockResolvedValue({ canAccessAdmin: true });

    expect(await renderPage()).toHaveAttribute(
      "data-can-edit-paths-and-flags",
      "true"
    );
  });

  it("skips the admin lookup when the configuration card is hidden", async () => {
    withCapability({ canManageLookups: true });
    mocks.getAdminCapabilityMock.mockResolvedValue({ canAccessAdmin: true });

    expect(await renderPage()).toHaveAttribute(
      "data-can-edit-paths-and-flags",
      "false"
    );
    expect(mocks.getAdminCapabilityMock).not.toHaveBeenCalled();
  });
});
