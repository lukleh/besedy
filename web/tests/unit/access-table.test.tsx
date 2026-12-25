import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import cs from "../../messages/cs.json";
import en from "../../messages/en.json";
import { AccessTable } from "@/components/catalog/access-table";
import { fetchJson } from "@/lib/api/fetch-json";

vi.mock("@/lib/api/fetch-json", () => ({ fetchJson: vi.fn() }));

function openRestoreDialog(locale: "cs" | "en", extraPermissions: string[]) {
  const messages = { cs, en }[locale];
  render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <QueryClientProvider client={new QueryClient()}>
        <AccessTable
          catalogId="c1"
          accessList={[
            {
              id: "g1",
              userId: "u1",
              role: "reader",
              extraPermissions,
              canManage: true,
              canRevoke: true,
              status: "REVOKED",
              notes: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              revokedAt: "2026-02-01T00:00:00.000Z",
              user: { id: "u1", name: "Jan", email: "jan@example.com", image: null },
              grantedBy: null,
              revokedBy: null,
            },
          ]}
          manageableRoles={["listener", "reader"]}
          canManageExtras
          grantableExtraPermissions={["bulk_export_transcripts", "download_audio"]}
          roleFilter="revoked"
          onSuccess={() => {}}
        />
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
  const text = messages.catalogSettings;
  fireEvent.click(screen.getByRole("button", { name: text.buttons.restore }));
  return { text, dialog: within(screen.getByRole("alertdialog")) };
}

describe("restoring access from the table", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchJson).mockResolvedValue({});
  });

  it.each(["cs", "en"] as const)("names the returning extra rights (%s)", async (locale) => {
    const { text, dialog } = openRestoreDialog(locale, [
      "bulk_export_transcripts",
      "download_audio",
    ]);
    expect(dialog.getByText(text.dialogs.restore.extras)).toBeInTheDocument();
    expect(dialog.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      text.extraPermissions.bulk_export_transcripts,
      text.extraPermissions.download_audio,
    ]);

    fireEvent.click(dialog.getByRole("button", { name: text.dialogs.restore.confirm }));
    await waitFor(() =>
      expect(fetchJson).toHaveBeenCalledWith(
        "/api/catalogs/c1/access/u1",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ action: "restore" }) })
      )
    );
  });

  it("mentions no extra rights when there are none", () => {
    const { text, dialog } = openRestoreDialog("en", []);
    expect(dialog.queryByText(text.dialogs.restore.extras)).not.toBeInTheDocument();
    expect(dialog.queryByRole("listitem")).not.toBeInTheDocument();
  });
});
