import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CorrectionWorkspace } from "@/components/correction/correction-workspace";
import { fetchJson } from "@/lib/api/fetch-json";

vi.mock("next-intl", () => ({
  useLocale: () => "cs",
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

vi.mock("@/lib/api/fetch-json", () => ({
  ApiError: class MockApiError extends Error {},
  fetchJson: vi.fn(),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/contexts/service-worker-context", () => ({
  useServiceWorker: () => ({
    isSupported: false,
    postMessage: vi.fn(() => false),
    subscribe: vi.fn(() => () => {}),
  }),
}));

const layout = vi.hoisted(() => ({ supported: true as boolean | null }));

vi.mock("@/components/correction/use-landscape-workspace", () => ({
  useLandscapeWorkspace: () => layout.supported,
}));

vi.mock("@/components/correction/correction-surface", () => ({
  CorrectionSurface: () => <div data-testid="correction-surface" />,
}));

const CATALOG_ID = "20251225_120000";
const HASH = "a".repeat(64);

function state(overrides: Record<string, unknown>) {
  return {
    catalogId: CATALOG_ID,
    audioHash: HASH,
    canStart: false,
    canPublish: true,
    guide: { revisionId: null, body: "guide", authorId: null, updatedAt: null, isDefault: true },
    candidateBackend: null,
    workspace: {
      id: "ws-1",
      catalogId: CATALOG_ID,
      audioHash: HASH,
      sourceBackend: "faster-whisper/large-v3@silero_vad_v6",
      sourceFingerprint: "f".repeat(64),
      spanCount: 2,
      spanDurationSeconds: 12,
      status: "ACTIVE",
      publicationId: "pub-0" as string | null,
      canUnpublish: true,
      unpublishPending: false,
      lockedByPublicationId: null,
      startedById: "user-1",
      createdAt: "2026-09-20T12:00:00.000Z",
    },
    progress: {
      spanCount: 2,
      totalDurationSeconds: 12,
      reviewedOnceDurationSeconds: 12,
      fullyApprovedDurationSeconds: 12,
      doneSpanCount: 2,
      blockedSpanCount: 0,
    },
    publication: {
      eligible: true,
      spanCount: 2,
      doneSpanCount: 2,
      blockedSpanCount: 0,
      unreviewedSpanCount: 0,
      awaitingSecondApprovalCount: 0,
    },
    activePublication: null,
    resume: null,
    ...overrides,
  };
}

const fetchJsonMock = vi.mocked(fetchJson);

const ACCEPTED = { consent: { accepted: true, version: "v", text: "terms" } };

function renderWorkspace(
  correctionState: ReturnType<typeof state> | Error,
  consent: unknown = ACCEPTED,
  canPublish = true,
  eventId: number | null = 42,
  entryOverrides: Record<string, unknown> = {},
) {
  fetchJsonMock.mockImplementation(async (input, options) => {
    const url = String(input);
    if (url.endsWith("/correction/publication") && options?.method === "DELETE") {
      return { unpublished: true, pendingIndexSync: true };
    }
    if (url.endsWith("/correction")) {
      if (correctionState instanceof Error) throw correctionState;
      return correctionState;
    }
    if (url.endsWith("/correction-consent")) {
      if (consent instanceof Error) throw consent;
      return consent;
    }
    if (url.endsWith("/entry")) return {
      entry: {
        hash: HASH,
        filename: "recording.wav",
        duration: "01:02:00",
        title: "Recording",
        curatedTitle: "Beseda v knihovně",
        dateYear: 2005,
        dateMonth: 2,
        dateDay: 19,
        location: { id: 1, name: "Městská knihovna" },
        album: { name: "Cyklus besed" },
        ...entryOverrides,
      },
    };
    throw new Error(`unexpected ${url}`);
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <CorrectionWorkspace catalogId={CATALOG_ID} hash={HASH} userId="user-1" canPublish={canPublish} eventId={eventId} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  fetchJsonMock.mockReset();
  layout.supported = true;
});

it("sends a narrow screen to the correction overview, like the header back control", () => {
  layout.supported = false;
  renderWorkspace(state({}));

  expect(screen.getByRole("link", { name: "overviewLink" })).toHaveAttribute(
    "href", `/catalog/${CATALOG_ID}/correction`
  );
});

it("keeps the heading as text when there is no visible event to link to", async () => {
  renderWorkspace(state({}), ACCEPTED, false, null);

  const heading = await screen.findByRole("heading", {
    name: "19. Února 2005 · Městská knihovna · 1 h 2 min",
  });
  expect(within(heading).queryByRole("link")).not.toBeInTheDocument();
});

it("falls back to the source file's date for an uncurated recording", async () => {
  renderWorkspace(state({}), ACCEPTED, false, null, {
    dateYear: null,
    dateMonth: null,
    dateDay: null,
    date: "2005-02-19",
  });

  expect(await screen.findByRole("heading", {
    name: "19. Února 2005 · Městská knihovna · 1 h 2 min",
  })).toBeInTheDocument();
});

it("never mixes curated date parts with the source file's date", async () => {
  renderWorkspace(state({}), ACCEPTED, false, null, {
    dateYear: null,
    dateMonth: 12,
    dateDay: null,
    date: "2005-06-15",
  });

  const header = await screen.findByTestId("correction-header");
  await within(header).findByRole("heading", { name: /Městská knihovna · 1 h 2 min/ });
  expect(header).not.toHaveTextContent("2005");
  expect(header).not.toHaveTextContent("Prosin");
  expect(header).not.toHaveTextContent("Červ");
});

describe("CorrectionWorkspace publication card", () => {
  it("keeps an ineligible publication disabled and explains why", async () => {
    renderWorkspace(state({ publication: { ...state({}).publication, eligible: false } }));

    const publication = await screen.findByRole("group", { name: "publishTitle" });
    expect(within(publication).getByRole("button", { name: "republish" })).toBeDisabled();
    expect(within(publication).getByText("publishBlocked")).toBeInTheDocument();
  });

  it("shows recording identity and progress without publication permission", async () => {
    renderWorkspace(state({}), ACCEPTED, false);

    expect(await screen.findByRole("heading", {
      name: "19. Února 2005 · Městská knihovna · 1 h 2 min",
    })).toBeInTheDocument();
    const header = screen.getByTestId("correction-header");
    expect(within(header).getByRole("link", {
      name: "19. Února 2005 · Městská knihovna · 1 h 2 min",
    })).toHaveAttribute("href", `/catalog/${CATALOG_ID}/event/42`);
    expect(header).not.toHaveTextContent("recording.wav");
    expect(header).not.toHaveTextContent("Beseda v knihovně");
    expect(header).not.toHaveTextContent("Cyklus besed");
    expect(screen.getByText(/progressSummary/)).toBeInTheDocument();
    // The app header's back control is the way back to the overview.
    expect(screen.queryByRole("link", { name: "overviewLink" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "publishTitle" })).not.toBeInTheDocument();
  });

  it("shows the duration and source name directly below the linked heading", async () => {
    const base = state({});
    renderWorkspace(base);

    const header = await screen.findByTestId("correction-header");
    expect(await within(header).findByRole("heading", { name: /1 h 2 min/ })).toBeInTheDocument();
    const source = within(header).getByText(base.workspace.sourceBackend);
    expect(source).toBeVisible();
    expect(source.tagName).toBe("P");
    expect(header.querySelector("details, summary")).toBeNull();
  });

  it("puts the publication controls before their status in reading order", async () => {
    renderWorkspace(state({}));

    const publication = await screen.findByRole("group", { name: "publishTitle" });
    const button = within(publication).getByRole("button", { name: "republish" });
    const status = within(publication).getByText("publishEligible");
    expect(
      button.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("offers publishing when nothing is in flight", async () => {
    renderWorkspace(state({}));

    expect(await screen.findByRole("button", { name: "republish" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "unpublish" })).toBeEnabled();
  });

  it("keeps Unpublish available for a retained search-only publication", async () => {
    const current = state({});
    current.workspace.publicationId = null;
    renderWorkspace(current);

    const unpublish = await screen.findByRole("button", { name: "unpublish" });
    expect(unpublish).toBeEnabled();
    expect(screen.getByRole("button", { name: "publish" })).toBeDisabled();
    fireEvent.click(unpublish);
    await waitFor(() => expect(fetchJsonMock).toHaveBeenCalledWith(
      `/api/catalogs/${CATALOG_ID}/recordings/${HASH}/correction/publication`,
      { method: "DELETE" },
    ));
  });

  it("offers an unpublish retry with no active publication while search catches up", async () => {
    const current = state({});
    current.workspace.publicationId = null;
    current.workspace.unpublishPending = true;
    renderWorkspace(current);

    expect(await screen.findByTestId("unpublish-pending")).toHaveTextContent("unpublishPending");
    expect(screen.getByRole("button", { name: "retryUnpublish" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "publish" })).toBeDisabled();
    expect(screen.queryByText("published")).not.toBeInTheDocument();
  });

  it("refreshes the durable unpublish state when the search job cannot be submitted", async () => {
    const current = state({});
    renderWorkspace(current);
    const unpublish = await screen.findByRole("button", { name: "unpublish" });
    const fetchInitial = fetchJsonMock.getMockImplementation()!;
    fetchJsonMock.mockImplementation(async (input, options) => {
      if (String(input).endsWith("/correction/publication") && options?.method === "DELETE") {
        current.workspace = {
          ...current.workspace, publicationId: null, unpublishPending: true,
        };
        throw new Error("Unpublish is recorded; retry submitting the search job");
      }
      return fetchInitial(input, options);
    });

    fireEvent.click(unpublish);

    expect(await screen.findByTestId("unpublish-pending")).toHaveTextContent("unpublishPending");
    expect(screen.getByRole("button", { name: "retryUnpublish" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "publish" })).toBeDisabled();
    expect(screen.queryByText("published")).not.toBeInTheDocument();
  });

  // A publication waiting for the search index locks the workspace on the
  // server; the controls say so instead of letting a click be refused.
  it("disables publishing and unpublishing while a publication is in flight", async () => {
    renderWorkspace(
      state({
        activePublication: {
          id: "pub-1",
          status: "ACTIVATING",
          attemptCount: 1,
          indexJobId: "job-1",
          createdAt: "2026-09-28T10:00:00.000Z",
          error: null,
        },
      })
    );

    expect(await screen.findByText("publishInFlight")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "republish" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "unpublish" })).toBeDisabled();
  });

  // A stalled publication is not a spinner forever: the cause is shown and
  // the publisher can pick it up again with the same authority they started
  // it with.
  it("shows why a publication stalled and offers a retry", async () => {
    renderWorkspace(
      state({
        activePublication: {
          id: "pub-1",
          status: "ACTIVATING",
          attemptCount: 2,
          indexJobId: null,
          createdAt: "2026-09-28T10:00:00.000Z",
          error: { code: "INDEX_SYNC_SUBMIT_FAILED", message: "jobs API unreachable" },
        },
      })
    );

    expect(await screen.findByTestId("publication-error")).toHaveTextContent(
      "INDEX_SYNC_SUBMIT_FAILED"
    );
    expect(screen.getByRole("button", { name: "retryPublish" })).toBeEnabled();
    expect(screen.queryByText("publishInFlight")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "unpublish" })).toBeDisabled();
  });

  // Publishing runs inside the request, so a pending publication the page
  // sees is a leftover from a crash. Nothing is running: no spinner, and the
  // publisher can pick it up.
  it("treats a leftover pending publication as interrupted and offers a retry", async () => {
    renderWorkspace(
      state({
        activePublication: {
          id: "pub-1",
          status: "PENDING",
          attemptCount: 1,
          indexJobId: null,
          createdAt: "2026-09-28T10:00:00.000Z",
          error: null,
        },
      })
    );

    expect(await screen.findByTestId("publication-error")).toHaveTextContent("publishInterrupted");
    expect(screen.getByRole("button", { name: "retryPublish" })).toBeEnabled();
    expect(screen.queryByText("publishInFlight")).not.toBeInTheDocument();
  });

  it("does not offer a retry for a rollback that stalled", async () => {
    renderWorkspace(
      state({
        activePublication: {
          id: "pub-1",
          status: "ROLLING_BACK",
          attemptCount: 1,
          indexJobId: null,
          createdAt: "2026-09-28T10:00:00.000Z",
          error: { code: "INDEX_SYNC_FAILED", message: "worker fell over" },
        },
      })
    );

    expect(await screen.findByTestId("publication-error")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "retryPublish" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "republish" })).toBeDisabled();
  });
});

it("offers a retry when the check cannot be loaded, instead of an empty page", async () => {
  renderWorkspace(new Error("network"));
  expect(await screen.findByRole("alert")).toHaveTextContent("loadFailed");
  const reads = fetchJsonMock.getMockImplementation()!;
  fetchJsonMock.mockImplementation(async (input, options) =>
    String(input).endsWith("/correction") ? state({}) : reads(input, options));
  fireEvent.click(screen.getByRole("button", { name: "segmentLinkRetry" }));
  expect(await screen.findByTestId("correction-surface")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

describe("CorrectionWorkspace contributor consent", () => {
  it("asks for consent before showing the workspace", async () => {
    renderWorkspace(state({}), { consent: { accepted: false, version: "v", text: "Souhlasím s trénováním." } });
    expect(await screen.findByTestId("correction-consent")).toBeInTheDocument();
    expect(screen.queryByTestId("correction-surface")).not.toBeInTheDocument();
  });

  // Read once before the first edit, formatted rather than as Markdown source.
  it("shows the whole guide, formatted, under the consent", async () => {
    const guide = "# Návod pro kontrolu přepisu\n\n- **Čísla** pište číslicemi.";
    renderWorkspace(
      state({ guide: { revisionId: "g1", body: guide, authorId: null, updatedAt: null, isDefault: false } }),
      { consent: { accepted: false, version: "v", text: "Souhlasím s trénováním." } }
    );
    const card = await screen.findByTestId("correction-consent-guide");
    expect(within(card).getByRole("heading", { level: 1, name: "Návod pro kontrolu přepisu" })).toBeInTheDocument();
    expect(within(card).getByText("Čísla").tagName).toBe("STRONG");
    expect(card).not.toHaveTextContent("**");
  });

  it("says so when consent cannot be checked, instead of an empty page", async () => {
    renderWorkspace(state({}), new Error("network"));
    expect(await screen.findByTestId("correction-consent-error")).toBeInTheDocument();
    expect(screen.getByText("consentRetry")).toBeInTheDocument();
    expect(screen.queryByTestId("correction-surface")).not.toBeInTheDocument();
  });

  it("shows the workspace once consent is given", async () => {
    renderWorkspace(state({}));
    expect(await screen.findByTestId("correction-surface")).toBeInTheDocument();
  });
});
