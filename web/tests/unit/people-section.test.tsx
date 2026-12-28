import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import cs from "../../messages/cs.json";
import en from "../../messages/en.json";
import { PeopleSection } from "@/components/people/people-section";
import { ApiError, fetchJson } from "@/lib/api/fetch-json";

vi.mock("@/lib/api/fetch-json", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/fetch-json")>()),
  fetchJson: vi.fn(),
}));

const t = en.people;
const roles = en.catalogSettings.catalogRoles;
const extras = en.catalogSettings.extraPermissions;

const grant = (id: string, overrides: Record<string, unknown> = {}) => ({
  userId: id,
  role: "listener",
  extraPermissions: [],
  canManage: true,
  canRevoke: true,
  status: "ACTIVE",
  notes: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  revokedAt: null,
  user: { name: `Name ${id}`, email: `${id}@example.com`, status: "ACTIVE" },
  grantedBy: null,
  revokedBy: null,
  ...overrides,
});
const waiting = {
  id: "new@example.com",
  email: "new@example.com",
  role: "reader",
  extraPermissions: [],
  canManage: true,
  notes: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  grantedBy: null,
};
const HOST = {
  manageableRoles: ["listener", "reader", "corrector"],
  canManageExtras: false,
  grantableExtraPermissions: ["bulk_export_transcripts", "download_audio"],
};
const ADMIN = {
  ...HOST,
  manageableRoles: ["listener", "reader", "corrector", "host", "curator", "catalog_admin"],
  canManageExtras: true,
};

const account = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `Name ${id}`,
  email: `${id}@example.com`,
  status: "ACTIVE",
  isAdmin: false,
  isSuperadmin: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  lastPlayedAt: null,
  ...overrides,
});
/** Who looks at the list, as the server page passes it on. */
const VIEWER = { userId: "me", isAdmin: false, isSuperadmin: false };
const SYSTEM_ADMIN = { ...VIEWER, isAdmin: true };
const SUPERADMIN = { ...SYSTEM_ADMIN, isSuperadmin: true };
const ACCOUNTS_URL = "/api/admin/users?include=activity";

async function show(
  accessList: ReturnType<typeof grant>[],
  permissions = HOST,
  {
    pendingUsers = [] as (typeof waiting)[],
    locale = "en" as "en" | "cs",
    viewer = VIEWER,
    accounts = [] as ReturnType<typeof account>[],
  } = {}
) {
  vi.mocked(fetchJson).mockImplementation(async (url, init) => {
    if (init?.method) return {};
    if (url === ACCOUNTS_URL) return accounts;
    return String(url).endsWith("/access") ? { accessList, ...permissions } : { pendingUsers };
  });
  render(
    <NextIntlClientProvider locale={locale} messages={{ cs, en }[locale]}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <PeopleSection catalogId="c1" viewer={viewer} />
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
  return within(await screen.findByTestId("people-list"));
}

const sent = () => {
  const call = vi.mocked(fetchJson).mock.calls.find(([, init]) => init?.method);
  return (
    call && {
      url: call[0],
      method: call[1]?.method,
      body: call[1]?.body ? JSON.parse(String(call[1].body)) : undefined,
    }
  );
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });

beforeEach(() => vi.clearAllMocks());

describe("the list", () => {
  it("shows who has access or waits for it, and finds who lost it only on request", async () => {
    const list = await show([grant("b"), grant("a"), grant("gone", { status: "REVOKED" })], HOST, {
      pendingUsers: [waiting],
    });
    expect(list.getAllByRole("button").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Name a"),
      expect.stringContaining("Name b"),
      expect.stringContaining("new@example.com"),
    ]);

    fireEvent.change(screen.getByRole("textbox", { name: t.search }), { target: { value: "GONE" } });
    const rows = screen.getByTestId("people-list");
    expect(within(rows).getAllByRole("button")).toHaveLength(1);
    expect(rows).toHaveTextContent(t.state.removed);
  });

  it("finds a name typed without its accents", async () => {
    const named = { name: "Jiří Nováček", email: "a@example.com", status: "ACTIVE" };
    await show([grant("a", { user: named }), grant("b")]);
    fireEvent.change(screen.getByRole("textbox", { name: t.search }), { target: { value: "novacek" } });
    const rows = within(screen.getByTestId("people-list")).getAllByRole("button");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Jiří Nováček");
  });

  it("folds a long list and unfolds all of it", async () => {
    const list = await show(Array.from({ length: 20 }, (_, i) => grant(`p${i}`)));
    expect(list.getAllByRole("button")).toHaveLength(15);
    fireEvent.click(button("Show all (20)"));
    expect(list.getAllByRole("button")).toHaveLength(20);
  });

  it("says that loading failed instead of showing nobody", async () => {
    vi.mocked(fetchJson).mockImplementation(async (url) => {
      if (String(url).endsWith("/access")) return { accessList: [], ...HOST };
      throw new ApiError("down", 403);
    });
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <PeopleSection catalogId="c1" viewer={VIEWER} />
        </QueryClientProvider>
      </NextIntlClientProvider>
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(t.loadError);
    expect(screen.queryByRole("button", { name: t.add.open })).not.toBeInTheDocument();
  });
});

describe("one person", () => {
  it("lets the viewer change only what the server allows", async () => {
    const list = await show([grant("a", { notes: "Old note" })]);
    fireEvent.click(list.getByRole("button"));

    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.queryByText(t.extras)).not.toBeInTheDocument();
    expect(button(t.save)).toBeDisabled();

    fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${roles.reader}`) }));
    fireEvent.change(screen.getByLabelText(t.note), { target: { value: "" } });
    fireEvent.click(button(t.save));
    // An emptied note is sent as empty, or the server would keep the old one.
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/catalogs/c1/access/a",
        method: "PUT",
        body: { role: "reader", extraPermissions: [], notes: "" },
      })
    );
    expect(await screen.findByText("Name a: saved")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the changes and says so when saving fails", async () => {
    const list = await show([grant("a")]);
    vi.mocked(fetchJson).mockRejectedValue(new ApiError("English detail", 500));
    fireEvent.click(list.getByRole("button"));
    fireEvent.change(screen.getByLabelText(t.note), { target: { value: "New note" } });
    fireEvent.click(button(t.save));
    expect(await screen.findByRole("alert")).toHaveTextContent(t.saveFailed);
    expect(screen.getByLabelText(t.note)).toHaveValue("New note");
  });

  describe("until the list has been read again after a change", () => {
    /** Answers changes at once and the list only when told to, with the new values. */
    async function saveReaderRole() {
      const list = await show([grant("a"), grant("b")]);
      const refresh = Promise.withResolvers<void>();
      vi.mocked(fetchJson).mockImplementation(async (url, init) => {
        if (init?.method) return {};
        await refresh.promise;
        return String(url).endsWith("/access")
          ? { accessList: [grant("a", { role: "reader" }), grant("b")], ...HOST }
          : { pendingUsers: [] };
      });
      fireEvent.click(list.getByRole("button", { name: /Name a/ }));
      fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${roles.reader}`) }));
      fireEvent.click(button(t.save));
      expect(await screen.findByText("Name a: saved")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      return { list, refresh };
    }

    it("opens nobody, so that old values cannot be saved over new ones", async () => {
      const { list, refresh } = await saveReaderRole();
      for (const name of [/Name a/, /Name b/]) {
        fireEvent.click(list.getByRole("button", { name }));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      }
      fireEvent.click(button(t.add.open));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      refresh.resolve();
      await waitFor(() => expect(button(t.add.open)).toHaveAttribute("aria-disabled", "false"));
      fireEvent.click(list.getByRole("button", { name: /Name a/ }));
      expect(screen.getByRole("radio", { name: new RegExp(`^${roles.reader}`) })).toBeChecked();
    });

    it("shows an error instead of the old list, until reading it succeeds", async () => {
      const { refresh } = await saveReaderRole();
      refresh.reject(new ApiError("down", 500));
      expect(await screen.findByRole("alert")).toHaveTextContent(t.loadError);
      expect(screen.queryByTestId("people-list")).not.toBeInTheDocument();
      expect(screen.getByText("Name a: saved")).toBeInTheDocument();
      expect(button(t.add.open)).toHaveAttribute("aria-disabled", "true");

      vi.mocked(fetchJson).mockImplementation(async (url) =>
        String(url).endsWith("/access")
          ? { accessList: [grant("a", { role: "reader" })], ...HOST }
          : { pendingUsers: [] }
      );
      fireEvent.click(button(t.retry));
      expect(await screen.findByTestId("people-list")).toHaveTextContent(roles.reader);
    });
  });

  it.each(["save", "remove"] as const)(
    "stays open and unchangeable until the server answers (%s), and then says that it failed",
    async (change) => {
      const list = await show([grant("a"), grant("b")]);
      const answer = Promise.withResolvers<object>();
      vi.mocked(fetchJson).mockReturnValueOnce(answer.promise);
      fireEvent.click(list.getByRole("button", { name: /Name a/ }));
      fireEvent.change(screen.getByLabelText(t.note), { target: { value: "New" } });
      if (change === "save") fireEvent.click(button(t.save));
      else {
        fireEvent.click(button(t.remove));
        const question = within(screen.getByRole("alertdialog"));
        fireEvent.click(question.getByRole("button", { name: t.remove }));
      }
      await waitFor(() => expect(screen.getByLabelText(t.note)).toBeDisabled());
      expect(button(t.save)).toBeDisabled();
      expect(button(t.remove)).toBeDisabled();
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(screen.getByRole("dialog")).toHaveTextContent("Name a");

      answer.reject(new ApiError("down", 500));
      expect(await screen.findByText(t.saveFailed)).toBeInTheDocument();
      expect(screen.getByLabelText(t.note)).toHaveValue("New");
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    }
  );

  it("reads the list again after a failed save, which may have been carried out", async () => {
    const list = await show([grant("a")]);
    vi.mocked(fetchJson).mockRejectedValueOnce(new TypeError("connection lost"));
    fireEvent.click(list.getByRole("button"));
    fireEvent.change(screen.getByLabelText(t.note), { target: { value: "New" } });
    fireEvent.click(button(t.save));
    expect(await screen.findByText(t.saveFailed)).toBeInTheDocument();
    // Two reads each: the first, and the one after the change.
    await waitFor(() =>
      expect(vi.mocked(fetchJson).mock.calls.filter(([, init]) => !init?.method)).toHaveLength(4)
    );
    expect(screen.getByLabelText(t.note)).toHaveValue("New");
  });

  it("shows access the viewer may not change as text, with the reason", async () => {
    const list = await show([
      grant("a", {
        role: "reader",
        extraPermissions: ["download_audio"],
        notes: "Friend",
        canManage: false,
      }),
    ]);
    fireEvent.click(list.getByRole("button"));

    const dialog = within(screen.getByRole("dialog"));
    for (const text of [roles.reader, extras.download_audio, "Friend", t.readOnly.adminOnly]) {
      expect(dialog.getByText(text)).toBeInTheDocument();
    }
    expect(dialog.queryByRole("radio")).not.toBeInTheDocument();
    expect(dialog.queryByRole("textbox")).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: t.save })).not.toBeInTheDocument();

    // Cutting off a person with extras is allowed even where editing is not.
    fireEvent.click(dialog.getByRole("button", { name: t.remove }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Only an administrator can give");
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: t.remove })
    );
    await waitFor(() =>
      expect(sent()).toMatchObject({ url: "/api/catalogs/c1/access/a", method: "DELETE" })
    );
  });

  it("tells the viewer why their own access is fixed", async () => {
    const list = await show([grant("me", { canManage: false, canRevoke: false })]);
    fireEvent.click(list.getByRole("button"));
    expect(screen.getByText(t.readOnly.self)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.remove })).not.toBeInTheDocument();
  });

  it("gives access back with the extras left ticked", async () => {
    await show([
      grant("x"),
      grant("a", {
        status: "REVOKED",
        role: "reader",
        extraPermissions: ["bulk_export_transcripts", "download_audio"],
        notes: "Friend",
      }),
    ], ADMIN);
    fireEvent.change(screen.getByRole("textbox", { name: t.search }), { target: { value: "Name a" } });
    fireEvent.click(within(screen.getByTestId("people-list")).getByRole("button"));

    const audio = screen.getByRole("checkbox", { name: new RegExp(`^${extras.download_audio}`) });
    expect(audio).toBeChecked();
    fireEvent.click(audio);
    fireEvent.click(button(t.restore));
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/catalogs/c1/access",
        method: "POST",
        body: {
          userId: "a",
          role: "reader",
          extraPermissions: ["bulk_export_transcripts"],
          notes: "Friend",
        },
      })
    );
  });

  it("returns the focus to the person's row, or to a button once the row is gone", async () => {
    const list = await show([grant("a"), grant("b")]);
    const row = list.getByRole("button", { name: /Name b/ });
    fireEvent.click(row);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(row).toHaveFocus());

    fireEvent.click(row);
    vi.mocked(fetchJson).mockImplementation(async (url, init) => {
      if (init?.method) return {};
      // The new list takes a moment, so the row is still there after the removal.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return String(url).endsWith("/access")
        ? { accessList: [grant("a")], ...HOST }
        : { pendingUsers: [] };
    });
    fireEvent.click(button(t.remove));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: t.remove })
    );
    await waitFor(() => expect(row).not.toBeInTheDocument());
    await waitFor(() => expect(button(t.add.open)).toHaveFocus());
  });

  it("changes a person who has not signed in yet", async () => {
    await show([], HOST, { pendingUsers: [waiting] });
    fireEvent.click(within(screen.getByTestId("people-list")).getByRole("button"));
    expect(screen.queryByLabelText(t.name)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${roles.listener}`) }));
    fireEvent.click(button(t.save));
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/catalogs/c1/pending-catalog-grants/new%40example.com",
        method: "PUT",
        body: { role: "listener", extraPermissions: [], notes: null },
      })
    );
  });
});

describe("adding", () => {
  const typeEmail = (value: string) => {
    fireEvent.click(button(t.add.open));
    fireEvent.change(screen.getByLabelText(t.email), { target: { value } });
  };

  it.each(["en", "cs"] as const)("adds an address and hands over a message to send (%s)", async (locale) => {
    const text = { en, cs }[locale].people;
    await show([grant("a")], HOST, { locale });
    fireEvent.click(button(text.add.open));
    fireEvent.change(screen.getByLabelText(text.email), { target: { value: " Eva@Example.com " } });
    fireEvent.click(button(text.add.submit));

    expect(await screen.findByText(text.add.doneTitle)).toBeInTheDocument();
    expect(sent()).toEqual({
      url: "/api/catalogs/c1/pending-catalog-grants",
      method: "POST",
      body: { email: "eva@example.com", role: "listener" },
    });
    expect(screen.getByText(text.welcome.noEmail)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`${window.location.origin}[^]*eva@example.com`))).toBeInTheDocument();
  });

  it("leads to a person who is already there instead of adding them again", async () => {
    await show([grant("a"), grant("gone", { status: "REVOKED" })]);
    typeEmail("GONE@example.com");
    expect(button(t.add.submit)).toBeDisabled();
    fireEvent.click(button(t.add.openKnown));
    expect(await screen.findByRole("button", { name: t.restore })).toBeInTheDocument();
  });

  it("recognises another spelling of a Gmail address", async () => {
    await show([], HOST, { pendingUsers: [{ ...waiting, email: "evanova@gmail.com" }] });
    typeEmail("Eva.Nova+work@googlemail.com");
    expect(button(t.add.openKnown)).toBeInTheDocument();
    expect(button(t.add.submit)).toBeDisabled();
  });

  it("does not let the form change while the person is being added", async () => {
    await show([grant("a")]);
    let answer = () => {};
    vi.mocked(fetchJson).mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve({}))));
    typeEmail("eva@example.com");
    fireEvent.click(button(t.add.submit));
    await waitFor(() => expect(screen.getByLabelText(t.email)).toBeDisabled());
    expect(screen.getByRole("radio", { name: new RegExp(`^${roles.reader}`) })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    answer();
    expect(await screen.findByText(t.add.doneTitle)).toBeInTheDocument();
  });

  it("keeps the message to send when the list cannot be read afterwards", async () => {
    await show([grant("a")]);
    vi.mocked(fetchJson).mockImplementation(async (_url, init) => {
      if (init?.method) return {};
      throw new ApiError("down", 500);
    });
    typeEmail("eva@example.com");
    fireEvent.click(button(t.add.submit));
    expect(await screen.findByText(t.add.doneTitle)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(t.loadError)).toBeInTheDocument());
    expect(screen.getByText(t.add.doneTitle)).toBeInTheDocument();
    // Without the list it could not tell who is already there.
    expect(button(t.add.another)).toBeDisabled();
  });

  it("does not open a known person from a list that could not be read again", async () => {
    await show([grant("a")]);
    vi.mocked(fetchJson).mockRejectedValue(new ApiError("down", 500));
    typeEmail("eva@example.com");
    fireEvent.click(button(t.add.submit));
    expect(await screen.findByText(t.loadError)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(t.email), { target: { value: "a@example.com" } });
    expect(button(t.add.openKnown)).toBeDisabled();
  });

  it.each([
    [403, t.add.adminOnly],
    [409, t.add.conflict],
    [500, t.saveFailed],
  ])("explains a refusal with status %i and keeps the form", async (status, message) => {
    await show([grant("a")]);
    vi.mocked(fetchJson).mockRejectedValueOnce(new ApiError("English detail", status));
    typeEmail("eva@example.com");
    fireEvent.click(button(t.add.submit));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByLabelText(t.email)).toHaveValue("eva@example.com");
  });

  it("is not offered to somebody who may give no role", async () => {
    await show([grant("a", { canManage: false, canRevoke: false })], {
      ...HOST,
      manageableRoles: [],
    });
    expect(screen.queryByRole("button", { name: t.add.open })).not.toBeInTheDocument();
  });
});

describe("accounts", () => {
  const people = [grant("a"), grant("boss", { canManage: false })];
  const accounts = [
    account("me", { isAdmin: true, isSuperadmin: true }),
    account("a"),
    account("boss", { isAdmin: true }),
    account("stranger", { lastActivityAt: null }),
    account("bad", { status: "BLOCKED" }),
  ];
  const row = (name: string) =>
    within(screen.getByTestId("people-list")).getByRole("button", { name: new RegExp(`^Name ${name}`) });
  const confirm = (name: string) =>
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name }));
  const ask = t.account.ask;

  it.each([
    ["host", HOST],
    ["catalog administrator", ADMIN],
  ])("are not asked for and not shown to a %s", async (_role, permissions) => {
    await show(people, permissions, { accounts });
    expect(vi.mocked(fetchJson).mock.calls.map(([url]) => url)).toEqual([
      "/api/catalogs/c1/access",
      "/api/catalogs/c1/pending-catalog-grants",
    ]);
    const list = screen.getByTestId("people-list");
    expect(within(list).getAllByRole("button")).toHaveLength(2);
    expect(list).not.toHaveTextContent(/Last activity|Besedy administrator/);

    fireEvent.click(row("a"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Name a");
    expect(dialog).not.toHaveTextContent(t.account.title);
    for (const action of [ask.block.action, ask.makeAdmin.action, ask.delete.action]) {
      expect(within(dialog).queryByRole("button", { name: action })).not.toBeInTheDocument();
    }
  });

  it("show a system administrator everybody, with what sets them apart", async () => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    expect(row("a")).toHaveTextContent(/Last activity: 3 days ago.*Listener/);
    expect(row("a")).not.toHaveTextContent(t.state.none);
    expect(row("stranger")).toHaveTextContent(/Last activity: none yet.*No access/);
    expect(row("bad")).toHaveTextContent(/No access.*Account blocked/);
    // An administrator needs no role, so "No access" would be wrong.
    expect(row("me")).toHaveTextContent(t.systemAdmin);
    expect(row("me")).not.toHaveTextContent(t.state.none);
    expect(row("boss")).toHaveTextContent(/Listener.*Besedy administrator/);
  });

  it("say so when they cannot be read, instead of leaving people out", async () => {
    vi.mocked(fetchJson).mockImplementation(async (url) => {
      if (url === ACCOUNTS_URL) throw new ApiError("down", 500);
      return String(url).endsWith("/access")
        ? { accessList: people, ...ADMIN }
        : { pendingUsers: [] };
    });
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <PeopleSection catalogId="c1" viewer={SYSTEM_ADMIN} />
        </QueryClientProvider>
      </NextIntlClientProvider>
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(t.loadError);
  });

  it("can be blocked after a question, and unblocked without one", async () => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(row("a"));
    fireEvent.click(button(ask.block.action));
    expect(sent()).toBeUndefined();
    confirm(ask.block.action);
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/admin/users/a",
        method: "PATCH",
        body: { status: "BLOCKED" },
      })
    );
    expect(await screen.findByText("Name a: account blocked")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(button(t.add.open)).toHaveAttribute("aria-disabled", "false"));

    vi.mocked(fetchJson).mockClear();
    fireEvent.click(row("bad"));
    fireEvent.click(button(t.account.unblock));
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/admin/users/bad",
        method: "PATCH",
        body: { status: "ACTIVE" },
      })
    );
  });

  it("can be deleted after a question", async () => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(row("stranger"));
    fireEvent.click(button(ask.delete.action));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("cannot be undone");
    expect(sent()).toBeUndefined();
    confirm(ask.delete.action);
    await waitFor(() =>
      expect(sent()).toEqual({ url: "/api/admin/users/stranger", method: "DELETE" })
    );
    expect(await screen.findByText("Name stranger: account deleted")).toBeInTheDocument();
  });

  it.each([
    [409, /events in the catalog.*block it instead/],
    [500, t.saveFailed],
  ])("explain why deleting failed with status %i, with blocking at hand", async (status, message) => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(row("a"));
    vi.mocked(fetchJson).mockRejectedValueOnce(new ApiError("English detail", status));
    fireEvent.click(button(ask.delete.action));
    confirm(ask.delete.action);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(button(ask.block.action)).toBeEnabled();
  });

  it("let only the superadmin change who is an administrator", async () => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(row("a"));
    expect(button(ask.block.action)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ask.makeAdmin.action })).not.toBeInTheDocument();
  });

  it.each([
    ["a", ask.makeAdmin.action, { method: "PUT", body: { isAdmin: true } }],
    ["boss", ask.removeAdmin.action, { method: "DELETE", body: undefined }],
  ])("let the superadmin change the administrator role of %s", async (id, action, request) => {
    await show(people, ADMIN, { accounts, viewer: SUPERADMIN });
    fireEvent.click(row(id));
    fireEvent.click(button(action));
    confirm(action);
    await waitFor(() =>
      expect(sent()).toEqual({ url: `/api/admin/users/${id}/admin-role`, ...request })
    );
  });

  it("cannot be blocked or deleted when they are the viewer's own or the superadmin's", async () => {
    const own = account("me", { isAdmin: true });
    const superadmin = account("top", { isAdmin: true, isSuperadmin: true });
    await show([grant("a")], ADMIN, { accounts: [own, superadmin], viewer: SYSTEM_ADMIN });
    for (const id of ["me", "top"]) {
      fireEvent.click(row(id));
      expect(screen.getByRole("dialog")).toHaveTextContent(/Last activity/);
      for (const action of [ask.block.action, ask.delete.action]) {
        expect(screen.queryByRole("button", { name: action })).not.toBeInTheDocument();
      }
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    }
  });

  it("without access get it only with a role chosen", async () => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(row("stranger"));
    for (const radio of screen.getAllByRole("radio")) expect(radio).not.toBeChecked();
    expect(button(t.save)).toBeDisabled();

    fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${roles.reader}`) }));
    fireEvent.click(button(t.give));
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/catalogs/c1/access",
        method: "POST",
        body: { userId: "stranger", role: "reader", extraPermissions: [], notes: "" },
      })
    );
    expect(await screen.findByText("Name stranger: access given")).toBeInTheDocument();
  });

  it("without access can be renamed without giving it", async () => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(row("stranger"));
    fireEvent.change(screen.getByLabelText(t.name), { target: { value: "New name" } });
    fireEvent.click(button(t.save));
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/admin/users/stranger",
        method: "PATCH",
        body: { name: "New name" },
      })
    );
  });

  it.each([
    ["a person whose access was removed", "gone", SYSTEM_ADMIN],
    ["the viewer, who has no role", "me", SYSTEM_ADMIN],
    ["the superadmin, by themselves", "me", SUPERADMIN],
  ])("let the name alone be saved for %s", async (_who, id, viewer) => {
    await show([grant("gone", { status: "REVOKED" })], ADMIN, {
      accounts: [
        account("gone"),
        account("me", { isAdmin: true, isSuperadmin: viewer.isSuperadmin }),
      ],
      viewer,
    });
    fireEvent.change(screen.getByRole("textbox", { name: t.search }), { target: { value: id } });
    fireEvent.click(row(id));
    expect(button(t.saveName)).toBeDisabled();
    const name = screen.getByLabelText(t.name);
    fireEvent.change(name, { target: { value: " " } });
    expect(button(t.saveName)).toBeDisabled();
    fireEvent.change(name, { target: { value: "New name " } });
    fireEvent.click(button(t.saveName));
    await waitFor(() =>
      expect(sent()).toEqual({
        url: `/api/admin/users/${id}`,
        method: "PATCH",
        body: { name: "New name" },
      })
    );
    expect(await screen.findByText("New name: saved")).toBeInTheDocument();
  });

  it("do not get the access back when Enter is pressed in the name", async () => {
    await show([grant("gone", { status: "REVOKED" })], ADMIN, {
      accounts: [account("gone"), account("a")],
      viewer: SYSTEM_ADMIN,
    });
    fireEvent.change(screen.getByRole("textbox", { name: t.search }), { target: { value: "gone" } });
    fireEvent.click(row("gone"));
    const name = screen.getByLabelText(t.name);
    // Not prevented, a browser would submit the form.
    expect(fireEvent.keyDown(name, { key: "Enter" })).toBe(false);
    expect(sent()).toBeUndefined();
    fireEvent.change(name, { target: { value: "New name" } });
    expect(fireEvent.keyDown(name, { key: "Enter" })).toBe(false);
    await waitFor(() =>
      expect(sent()).toMatchObject({ url: "/api/admin/users/gone", method: "PATCH" })
    );
  });

  it("keep the viewer's own access as it is, and a host's own name too", async () => {
    await show([grant("me", { canManage: false, canRevoke: false })], ADMIN, {
      accounts: [account("me", { isAdmin: true })],
      viewer: SYSTEM_ADMIN,
    });
    fireEvent.click(row("me"));
    expect(screen.getByText(t.readOnly.self)).toBeInTheDocument();
    expect(screen.getByLabelText(t.name)).toBeEnabled();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();

    cleanup();
    await show([grant("me", { canManage: false, canRevoke: false })]);
    fireEvent.click(row("me"));
    expect(screen.queryByLabelText(t.name)).not.toBeInTheDocument();
  });

  it.each([
    ["without a role", []],
    ["with a role", [grant("top")]],
  ])("let only the superadmin rename the superadmin (%s)", async (_state, access) => {
    const accounts = [
      account("me", { isAdmin: true }),
      account("top", { isAdmin: true, isSuperadmin: true }),
    ];
    await show(access, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(row("top"));
    expect(screen.getByRole("dialog")).toHaveTextContent("Name top");
    expect(screen.queryByLabelText(t.name)).not.toBeInTheDocument();
    expect(button(t.save)).toBeDisabled();
  });

  it.each([
    ["without a role", [], /No access.*Account not active/],
    ["with a role", [grant("late", { user: { ...grant("late").user, status: "PENDING" } })], /Account not active.*Listener/],
  ])("that are not active say so and can be activated (%s)", async (_state, access, text) => {
    await show(access, ADMIN, {
      accounts: [account("a"), account("late", { status: "PENDING" })],
      viewer: SYSTEM_ADMIN,
    });
    expect(row("late")).toHaveTextContent(text);
    expect(row("late")).not.toHaveTextContent(t.state.waiting);
    expect(row("a")).not.toHaveTextContent(t.state.inactive);

    fireEvent.click(row("a"));
    expect(screen.queryByRole("button", { name: t.account.activate })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    fireEvent.click(row("late"));
    expect(screen.getByRole("dialog")).toHaveTextContent(t.account.isInactive);
    expect(button(ask.block.action)).toBeInTheDocument();
    fireEvent.click(button(t.account.activate));
    await waitFor(() =>
      expect(sent()).toEqual({
        url: "/api/admin/users/late",
        method: "PATCH",
        body: { status: "ACTIVE" },
      })
    );
    expect(await screen.findByText("Name late: account activated")).toBeInTheDocument();
  });

  it.each([
    ["system administrator", SYSTEM_ADMIN, "Only an administrator will be able to add"],
    ["catalog administrator", VIEWER, "You can add the same email again later"],
  ])("a %s learns who can undo removing somebody who has not signed in", async (_who, viewer, text) => {
    await show([], ADMIN, { pendingUsers: [waiting], viewer });
    fireEvent.click(within(screen.getByTestId("people-list")).getByRole("button"));
    fireEvent.click(button(t.remove));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(text);
  });

  it("without access are recognised when somebody adds their address", async () => {
    await show(people, ADMIN, { accounts, viewer: SYSTEM_ADMIN });
    fireEvent.click(button(t.add.open));
    fireEvent.change(screen.getByLabelText(t.email), { target: { value: "stranger@example.com" } });
    expect(screen.getByRole("dialog")).toHaveTextContent("Name stranger already has an account");
    expect(button(t.add.submit)).toBeDisabled();
  });

  it("can be picked out by what sets them apart", async () => {
    await show([...people, grant("gone", { status: "REVOKED" })], ADMIN, {
      accounts: [...accounts, account("gone")],
      viewer: SYSTEM_ADMIN,
    });
    const names = () =>
      within(screen.getByTestId("people-list"))
        .getAllByRole("button", { hidden: true })
        .map((item) => /Name (\w+?)(?=\1@)/.exec(item.textContent!)?.[1]);
    const pick = (label: string) => {
      // jsdom matches no media query, which makes it a phone with a drawer.
      const trigger = { name: new RegExp(`^${t.filter.label}`), hidden: true };
      fireEvent.click(screen.getByRole("button", trigger));
      fireEvent.click(screen.getByRole("button", { name: label }));
    };
    expect(names()).toEqual(["a", "bad", "boss", "me", "stranger"]);
    pick("Besedy administrators (2)");
    expect(names()).toEqual(["boss", "me"]);
    pick("No access (2)");
    expect(names()).toEqual(["bad", "stranger"]);
    pick("Blocked (1)");
    expect(names()).toEqual(["bad"]);
  });
});
