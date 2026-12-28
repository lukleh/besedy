import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import cs from "../../messages/cs.json";
import en from "../../messages/en.json";
import IngestPage from "@/app/(app)/admin/ingest/page";
import { UploadResults } from "@/app/(app)/admin/ingest/upload-results";
import { ApiError } from "@/lib/api/fetch-json";
import { INGEST_ERROR_CODES, type UploadResult } from "@/lib/ingest/types";

const mocks = vi.hoisted(() => ({ fetchJson: vi.fn(), admin: vi.fn() }));

vi.mock("@/lib/api/fetch-json", async (original) => ({
  ...(await original<typeof import("@/lib/api/fetch-json")>()),
  fetchJson: mocks.fetchJson,
}));
vi.mock("@/lib/access/require-sprava-page", () => ({
  requireSpravaPage: vi.fn(async () => ({ userId: "u1", pageIds: ["ingest"] })),
}));
vi.mock("@/lib/access/capabilities", () => ({ getAdminCapability: mocks.admin }));
vi.mock("@/lib/archive", () => ({ requireArchive: vi.fn(async () => ({ id: "c1", label: null })) }));
vi.mock("@/app/(app)/admin/ingest/ingest-content", () => ({ default: () => <p>upload form</p> }));

const HASH = "a".repeat(64);
const result: UploadResult = {
  id: "one",
  originalFilename: "talk.mp3",
  sizeBytes: 1000,
  status: "SUCCEEDED",
  statusUnconfirmed: false,
  errorCode: null,
  audioHash: HASH,
  eventId: 12,
  uploaderName: "Jana Nová",
  recorderName: "Petr",
  locationName: "Praha",
  dateYear: 2026,
  dateMonth: 11,
  dateDay: 30,
  createdAt: "2026-12-01T10:00:00.000Z",
};

function show(page: ReactNode = <UploadResults catalogId="c1" />, locale: "en" | "cs" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale={locale} timeZone="UTC" messages={{ en, cs }[locale]}>
        {page}
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

const rows = () => screen.findAllByTestId("ingest-intake-row");

describe("uploads for those who do not upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.admin.mockResolvedValue({ canAccessAdmin: false });
    mocks.fetchJson.mockResolvedValue({ intakes: [result] });
  });

  it("shows the state and links, and nothing to change", async () => {
    show(await IngestPage());
    const [row] = await rows();
    expect(row).toHaveTextContent("talk.mp3");
    expect(row).toHaveTextContent("Done");
    expect(row).toHaveTextContent("Uploaded by Jana Nová");
    expect(within(row).getByRole("link", { name: "Open recording" })).toHaveAttribute(
      "href",
      `/catalog/c1/recording/${HASH}`
    );
    expect(within(row).getByRole("link", { name: "Open event" })).toHaveAttribute("href", "/catalog/c1/event/12");
    expect(screen.queryByText("upload form")).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Refresh"]);
    expect(mocks.fetchJson.mock.calls.map(([url]) => url)).toEqual(["/api/catalogs/c1/uploads"]);
  });

  it("gives a system administrator the page with the upload form", async () => {
    mocks.admin.mockResolvedValue({ canAccessAdmin: true });
    show(await IngestPage());
    expect(screen.getByText("upload form")).toBeInTheDocument();
    expect(screen.queryByTestId("upload-results-page")).toBeNull();
  });

  it("links to nothing that is not there", async () => {
    mocks.fetchJson.mockResolvedValue({
      intakes: [{ ...result, audioHash: null, eventId: null, uploaderName: null }],
    });
    show();
    const [row] = await rows();
    expect(within(row).queryAllByRole("link")).toEqual([]);
    expect(row).not.toHaveTextContent("Uploaded by");
  });

  it("says a known error in the ordinary words and an unknown one in a general sentence", async () => {
    mocks.fetchJson.mockResolvedValue({
      intakes: [
        { ...result, id: "1", status: "REJECTED", errorCode: "duplicate" },
        { ...result, id: "2", status: "FAILED", errorCode: "unknown" },
        { ...result, id: "3", status: "FAILED", errorCode: "job_missing" },
      ],
    });
    show();
    const [known, unknown, server] = await rows();
    expect(known).toHaveTextContent("Already in the catalog (same audio)");
    expect(unknown).toHaveTextContent("Something went wrong. The system administrators can see the details.");
    expect(server).toHaveTextContent("Something went wrong. The system administrators can see the details.");
  });

  it.each(["en", "cs"] as const)("never tells them to do what only an administrator can (%s)", async (locale) => {
    mocks.fetchJson.mockResolvedValue({
      intakes: INGEST_ERROR_CODES.map((errorCode) => ({ ...result, id: errorCode, status: "FAILED", errorCode })),
    });
    show(undefined, locale);
    expect(await rows()).toHaveLength(INGEST_ERROR_CODES.length);
    const { retrySubmit, remove } = { en, cs }[locale].admin.ingest.jobs;
    const text = document.body.textContent!;
    for (const instruction of [retrySubmit, remove, "run-pipeline", "worker log", "logu workeru", "Sync catalog", "Synchronizovat"]) {
      expect(text).not.toContain(instruction);
    }
  });

  it("warns when the state of a running upload could not be checked", async () => {
    mocks.fetchJson.mockResolvedValue({
      intakes: [{ ...result, status: "RUNNING", audioHash: null, eventId: null, statusUnconfirmed: true }],
    });
    show();
    expect(await screen.findByTestId("ingest-intake-warning")).toHaveTextContent("Status is not updating");
  });

  it("says that nothing was uploaded only when the server said so", async () => {
    mocks.fetchJson.mockResolvedValue({ intakes: [] });
    show();
    expect(await screen.findByText("No recordings have been uploaded yet.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error when the list cannot be loaded", async () => {
    mocks.fetchJson.mockRejectedValue(new ApiError("Failed to fetch upload", 500, null));
    show();
    expect(await screen.findByRole("alert")).toHaveTextContent("The uploaded files could not be loaded.");
    expect(screen.queryByText("No recordings have been uploaded yet.")).toBeNull();
  });

  it("shows an error, not an empty list, while the browser is offline", async () => {
    onlineManager.setOnline(false);
    try {
      show();
      expect(await screen.findByRole("alert")).toHaveTextContent("The uploaded files could not be loaded.");
      expect(screen.queryByText("No recordings have been uploaded yet.")).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
