import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";
import en from "../../messages/en.json";
import IngestContent from "@/app/(app)/admin/ingest/ingest-content";
import { ReloadSafetyProvider, useReloadSafety } from "@/contexts/reload-safety-context";
import { ApiError } from "@/lib/api/fetch-json";
import type { RecordingIntakeDto } from "@/lib/ingest/types";

const mocks = vi.hoisted(() => ({
  fetchJson: vi.fn(),
  finalizeUpload: vi.fn(),
  uploadRecording: vi.fn(),
}));

vi.mock("@/hooks/use-archive", () => ({
  useArchive: () => ({ data: { id: "source", label: "Catalog" } }),
}));
vi.mock("@/hooks/use-metadata-enums", () => ({
  useLocations: () => ({ data: [] }),
  useRecorders: () => ({ data: [] }),
}));
vi.mock("@/lib/api/fetch-json", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/fetch-json")>()),
  fetchJson: mocks.fetchJson,
}));
vi.mock("@/lib/ingest/upload-client", () => ({
  finalizeUpload: mocks.finalizeUpload,
  uploadRecording: mocks.uploadRecording,
}));
vi.mock("@/app/(app)/admin/ingest/post-command-card", () => ({
  PostCommandCard: () => null,
}));

const received: RecordingIntakeDto = {
  id: "cmf9abcdefghijklmnopqrstu",
  catalogId: "source",
  catalogLabel: "Catalog",
  originalFilename: "talk.mp3",
  sizeBytes: 3,
  receivedBytes: 3,
  mimeType: "audio/mpeg",
  status: "UPLOADING",
  jobId: null,
  audioHash: null,
  errorCode: null,
  errorMessage: null,
  requestedBy: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  finishedAt: null,
};

function Blockers() {
  return <output data-testid="blockers">{useReloadSafety().automaticBlockerKinds.join()}</output>;
}

function renderPage() {
  const client = new QueryClient();
  const tree = (onPage: boolean) => (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="en" messages={en}>
        <ReloadSafetyProvider>
          <Blockers />
          {onPage && <IngestContent />}
        </ReloadSafetyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(tree(true));
  return { leavePage: () => rerender(tree(false)) };
}

it("holds back an automatic update until the upload ends, also after leaving the page", async () => {
  mocks.fetchJson.mockImplementation(async () => ({ intakes: [] }));
  let finish: (intake: RecordingIntakeDto) => void = () => {};
  mocks.uploadRecording.mockImplementation(
    () => new Promise<RecordingIntakeDto>((resolve) => { finish = resolve; })
  );
  const { leavePage } = renderPage();
  await screen.findByText("No recordings have been uploaded yet.");
  expect(screen.getByTestId("blockers")).toBeEmptyDOMElement();

  fireEvent.change(screen.getByTestId("ingest-file-input"), {
    target: { files: [new File(["abc"], "talk.mp3", { type: "audio/mpeg" })] },
  });
  fireEvent.click(screen.getByTestId("ingest-upload-button"));
  await waitFor(() => expect(screen.getByTestId("blockers")).toHaveTextContent("upload"));
  await waitFor(() => expect(mocks.uploadRecording).toHaveBeenCalled());

  leavePage();
  expect(screen.getByTestId("blockers")).toHaveTextContent("upload");
  await act(async () => finish({ ...received, status: "QUEUED" }));
  await waitFor(() => expect(screen.getByTestId("blockers")).toBeEmptyDOMElement());
});

it("offers Retry submit after a failed finalize until the upload is submitted", async () => {
  let intakes: RecordingIntakeDto[] = [];
  mocks.fetchJson.mockImplementation(async () => ({ intakes }));
  mocks.uploadRecording.mockImplementation(async () => {
    intakes = [received];
    throw new TypeError("Failed to fetch");
  });
  // The first submit went through after all; only its response was lost.
  mocks.finalizeUpload.mockImplementation(async () => {
    intakes = [{ ...received, status: "QUEUED" }];
    throw new ApiError("Upload has already been submitted", 409, null);
  });

  renderPage();
  await screen.findByText("No recordings have been uploaded yet.");

  fireEvent.change(screen.getByTestId("ingest-file-input"), {
    target: { files: [new File(["abc"], "talk.mp3", { type: "audio/mpeg" })] },
  });
  fireEvent.click(screen.getByTestId("ingest-upload-button"));

  fireEvent.click(await screen.findByRole("button", { name: "Retry submit" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Retry submit" })).toBeNull()
  );
  expect(mocks.finalizeUpload).toHaveBeenCalledWith(received.id);
});

it("discards a received upload that cannot be submitted", async () => {
  let intakes = [received];
  mocks.fetchJson.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") intakes = [];
    return { intakes };
  });
  renderPage();

  fireEvent.click(await screen.findByTestId("ingest-remove-button"));
  expect(screen.getByRole("alertdialog")).toHaveTextContent("It never reached the catalog");
  fireEvent.click(screen.getByTestId("ingest-remove-confirm"));

  await screen.findByText("No recordings have been uploaded yet.");
  expect(mocks.fetchJson).toHaveBeenCalledWith(`/api/admin/ingest/uploads/${received.id}`, {
    method: "DELETE",
  });
});

it("offers no discard while the file is still arriving", async () => {
  mocks.fetchJson.mockImplementation(async () => ({ intakes: [{ ...received, receivedBytes: 1 }] }));
  renderPage();

  await screen.findByText("talk.mp3");
  expect(screen.queryByTestId("ingest-remove-button")).toBeNull();
});

it("offers only Retry submit once a submit may have started a run", async () => {
  mocks.fetchJson.mockImplementation(async () => ({
    intakes: [{ ...received, errorCode: "submit_unconfirmed" }],
  }));
  renderPage();

  await screen.findByRole("button", { name: "Retry submit" });
  expect(screen.getByText(/not certain that processing started/)).toBeInTheDocument();
  expect(screen.queryByTestId("ingest-remove-button")).toBeNull();
});

it.each([
  ["CANCELLED", null, "If the recording already reached the catalog"],
  ["CANCELLED", "a".repeat(64), "If the recording already reached the catalog"],
  ["FAILED", null, "If the recording already reached the catalog"],
  ["REJECTED", "a".repeat(64), "It never reached the catalog"],
] as const)("says what removing a %s upload with hash %s deletes", async (status, audioHash, text) => {
  mocks.fetchJson.mockImplementation(async () => ({ intakes: [{ ...received, status, audioHash }] }));
  renderPage();

  fireEvent.click(await screen.findByRole("button", { name: /^Remove/ }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent(text);
});

it("shows an administrator the address and the raw message", async () => {
  mocks.fetchJson.mockImplementation(async () => ({
    intakes: [
      {
        ...received,
        status: "FAILED",
        errorCode: "removal_owner_mismatch",
        errorMessage: "/srv/data: no such file",
        requestedBy: { id: "u1", name: null, email: "nameless@example.com" },
      },
    ],
  }));
  renderPage();

  const row = await screen.findByTestId("ingest-intake-row");
  expect(row).toHaveTextContent("Uploaded by nameless@example.com");
  expect(row).toHaveTextContent("removal_owner_mismatch");
  expect(row).toHaveTextContent("/srv/data: no such file");
});
