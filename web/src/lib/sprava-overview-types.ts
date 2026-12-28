import { z } from "zod";

const place = {
  locationName: z.string().nullable(),
  dateYear: z.number().nullable(),
  dateMonth: z.number().nullable(),
  dateDay: z.number().nullable(),
};

/** One thing that waits for the person who asks. What is not theirs is not sent. */
export const todoSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("failedUploads"),
    count: z.number(),
    newest: z.object({ ...place, filename: z.string(), at: z.string() }),
  }),
  z.object({ kind: z.literal("failedSync"), lastSuccessAt: z.string().nullable() }),
  z.object({
    kind: z.literal("readyTranscripts"),
    count: z.number(),
    first: z.array(z.object(place)),
  }),
  z.object({ kind: z.literal("unassignedRecordings"), count: z.number() }),
  z.object({ kind: z.literal("refusedSignIn"), email: z.string(), at: z.string() }),
  z.object({
    kind: z.literal("appErrors"),
    people: z.number(),
    message: z.string(),
    at: z.string(),
  }),
]);

export const spravaOverviewSchema = z.object({
  todo: z.array(todoSchema),
  /** Oldest week first; the last one is still running. */
  listeners: z.array(z.object({ week: z.string(), people: z.number() })),
});

export type Todo = z.infer<typeof todoSchema>;
export type SpravaOverview = z.infer<typeof spravaOverviewSchema>;
