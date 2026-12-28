import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { audioSourcesQueryOptions } from "@/app/(app)/catalog/[catalogId]/recording/[hash]/audio-sources-query";

const CATALOG = "20250101_120000";
const HASH = "a".repeat(64);
const SOURCES = {
  hash: HASH,
  sources: [
    {
      id: "archived",
      label: "Archived",
      type: "archived",
      available: true,
      formats: ["webm", "aac"],
    },
  ],
  defaultSource: "archived",
};

describe("audioSourcesQueryOptions", () => {
  afterEach(() => vi.unstubAllGlobals());

  // Without them an iPhone would switch from the AAC copy to the WebM.
  it("keeps the known formats when a later request fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(SOURCES))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("Load failed"));
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = new QueryClient();
    const options = { ...audioSourcesQueryOptions(CATALOG, HASH), staleTime: 0 };

    for (let request = 0; request < 3; request += 1) {
      expect(await queryClient.fetchQuery(options)).toEqual(SOURCES);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("answers with no sources when the first request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));

    expect(await new QueryClient().fetchQuery(audioSourcesQueryOptions(CATALOG, HASH))).toEqual({
      hash: HASH,
      sources: [],
      defaultSource: "archived",
    });
  });
});
