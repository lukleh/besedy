import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";
import en from "../../messages/en.json";
import IngestContent from "@/app/(app)/admin/ingest/ingest-content";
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

  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <IngestContent />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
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
