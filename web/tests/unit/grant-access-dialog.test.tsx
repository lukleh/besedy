import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";
import messages from "../../messages/en.json";
import { GrantAccessDialog } from "@/components/catalog/grant-access-dialog";
import { fetchJson } from "@/lib/api/fetch-json";

vi.mock("@/lib/api/fetch-json", () => ({ fetchJson: vi.fn() }));

const EXTRA = messages.catalogSettings.extraPermissions.bulk_export_transcripts;

async function choose(user: Record<string, unknown>) {
  vi.mocked(fetchJson).mockImplementation(async (url) =>
    String(url).includes("/users?")
      ? { canInvite: false, users: [{ id: "u1", name: "Jan", email: "jan@example.com", image: null, ...user }] }
      : {}
  );
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <QueryClientProvider client={new QueryClient()}>
        <GrantAccessDialog
          catalogId="c1"
          manageableRoles={["listener", "reader"]}
          canManageExtras
          grantableExtraPermissions={["bulk_export_transcripts"]}
          open
          onOpenChange={() => {}}
          onSuccess={() => {}}
        />
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
  const search = screen.getByRole("combobox");
  fireEvent.focus(search);
  fireEvent.change(search, { target: { value: "jan" } });
  fireEvent.click(await screen.findByText("Jan"));
}

beforeEach(() => vi.clearAllMocks());

it("shows the old extra rights and note of a person being restored", async () => {
  await choose({
    type: "revoked",
    previousRole: "reader",
    extraPermissions: ["bulk_export_transcripts"],
    notes: "Friend of the house",
  });

  const extra = await screen.findByRole("checkbox", { name: new RegExp(EXTRA) });
  expect(extra).toBeChecked();
  expect(screen.getByDisplayValue("Friend of the house")).toBeInTheDocument();

  fireEvent.click(extra);
  fireEvent.click(
    screen.getByRole("button", { name: messages.catalogSettings.dialogs.grantAccess.restoreButton })
  );
  await waitFor(() => {
    const post = vi.mocked(fetchJson).mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
      role: "reader",
      extraPermissions: [],
      notes: "Friend of the house",
    });
  });
});

it("keeps a first grant role-only", async () => {
  await choose({ type: "available" });
  await screen.findByLabelText(messages.catalogSettings.dialogs.grantAccess.notesLabel);
  expect(screen.queryByText(EXTRA)).not.toBeInTheDocument();
});
