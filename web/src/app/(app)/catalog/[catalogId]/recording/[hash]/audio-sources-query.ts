import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { fetchJson } from "@/lib/api/fetch-json";
import { buildAudioSourcesUrl } from "@/lib/api/recording-urls";

interface AudioSource {
  id: string;
  label: string;
  type: "archived";
  available: boolean;
  formats?: string[];
}

export interface AudioSourcesResponse {
  hash: string;
  sources: AudioSource[];
  defaultSource: string;
}

const audioSourceSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.literal("archived"),
  available: z.boolean(),
  formats: z.array(z.string()).optional(),
});

const audioSourcesResponseSchema = z.object({
  hash: z.string(),
  sources: z.array(audioSourceSchema),
  defaultSource: z.string(),
});

/** The audio sources request, shared by the recording page and by neighbor
 * preloading. */
export function audioSourcesQueryOptions(catalogId: string, hash: string) {
  const queryKey = ["audio-variants", hash, catalogId] as const;
  return {
    queryKey,
    queryFn: async ({ client }: { client: QueryClient }): Promise<AudioSourcesResponse> => {
      try {
        return await fetchJson<AudioSourcesResponse>(buildAudioSourcesUrl(catalogId, hash), {
          schema: audioSourcesResponseSchema,
        });
      } catch {
        // Keep the formats already known: without them an iPhone that has just
        // reconnected would leave the AAC copy for the WebM it cannot stream.
        const known = client.getQueryData<AudioSourcesResponse>(queryKey);
        return known ?? { hash, sources: [], defaultSource: "archived" };
      }
    },
  };
}
