import { z } from "zod";
import { OVERVIEW_TABS, READER_STATES, WORK_STAGES } from "@/lib/correction/overview-status";

export const spanStateSchema = z.enum([
  "needs_attention",
  "done",
  "needs_second_approval",
  "not_reviewed",
]);

export type SpanState = z.infer<typeof spanStateSchema>;

export const spanViewSchema = z.object({
  id: z.string(),
  ordinal: z.number(),
  startSeconds: z.number(),
  endSeconds: z.number(),
  originalText: z.string(),
  text: z.string(),
  revisionId: z.string(),
  isEdited: z.boolean(),
  state: spanStateSchema,
  approverIds: z.array(z.string()),
  disapproverIds: z.array(z.string()),
  commentCount: z.number(),
  lastEditedById: z.string().nullable(),
  lastEditedAt: z.string().nullable(),
  /** ADR 0012 speech regions in samples */
  speechRegions: z.array(z.array(z.number())).min(1),
  flags: z
    .array(
      z.object({
        kind: z.enum(["UNCLEAR", "OVERLAP", "OTHER_LANGUAGE", "MUSIC_NOISE", "CUT_WORD", "OTHER", "EXCLUDE_FROM_TRAINING"]),
        languageCode: z.string().nullable(),
        comment: z.string().nullable(),
        actorKey: z.string(),
        setAt: z.string(),
      })
    ),
  machineWords: z
    .array(z.object({ word: z.string(), start: z.number(), end: z.number() })),
});

export type SpanView = z.infer<typeof spanViewSchema>;

export const spanPageSchema = z.object({
  workspaceId: z.string(),
  offset: z.number(),
  limit: z.number(),
  total: z.number(),
  spans: z.array(spanViewSchema),
});

export type SpanPage = z.infer<typeof spanPageSchema>;

export const workspaceSummarySchema = z.object({
  id: z.string(),
  catalogId: z.string(),
  audioHash: z.string(),
  sourceBackend: z.string(),
  sourceFingerprint: z.string(),
  spanCount: z.number(),
  spanDurationSeconds: z.number(),
  status: z.enum(["ACTIVE", "ARCHIVED"]),
  publicationId: z.string().nullable(),
  canUnpublish: z.boolean(),
  unpublishPending: z.boolean(),
  lockedByPublicationId: z.string().nullable(),
  startedById: z.string().nullable(),
  createdAt: z.string(),
});

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

export const publicationEligibilitySchema = z.object({
  eligible: z.boolean(),
  spanCount: z.number(),
  doneSpanCount: z.number(),
  blockedSpanCount: z.number(),
  unreviewedSpanCount: z.number(),
  awaitingSecondApprovalCount: z.number(),
});

export type PublicationEligibility = z.infer<typeof publicationEligibilitySchema>;

export const publicationErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export const inFlightPublicationSchema = z.object({
  id: z.string(),
  status: z.enum(["PENDING", "ACTIVATING", "ROLLING_BACK"]),
  attemptCount: z.number(),
  indexJobId: z.string().nullable(),
  createdAt: z.string(),
  error: publicationErrorSchema.nullable(),
});

export type InFlightPublication = z.infer<typeof inFlightPublicationSchema>;

export const publishResultSchema = z.object({
  publicationId: z.string(),
  status: z.enum(["SUCCEEDED", "ACTIVATING", "FAILED"]),
  resumed: z.boolean(),
  error: publicationErrorSchema.nullable(),
});

export type PublishResult = z.infer<typeof publishResultSchema>;

export const correctionStateSchema = z.object({
  catalogId: z.string(),
  audioHash: z.string(),
  /** The recording is primary now, so a workspace may be started */
  canStart: z.boolean(),
  canPublish: z.boolean(),
  guide: z.object({
    revisionId: z.string().nullable(),
    body: z.string(),
    authorId: z.string().nullable(),
    updatedAt: z.string().nullable(),
    isDefault: z.boolean(),
  }),
  candidateBackend: z.string().nullable(),
  workspace: workspaceSummarySchema.nullable(),
  progress: z
    .object({
      spanCount: z.number(),
      totalDurationSeconds: z.number(),
      reviewedOnceDurationSeconds: z.number(),
      fullyApprovedDurationSeconds: z.number(),
      doneSpanCount: z.number(),
      blockedSpanCount: z.number(),
    })
    .nullable(),
  publication: publicationEligibilitySchema.nullable(),
  /** The publication currently holding the workspace, with its last error */
  activePublication: inFlightPublicationSchema.nullable(),
  resume: z
    .object({ spanId: z.string(), ordinal: z.number() })
    .nullable(),
});

export type CorrectionState = z.infer<typeof correctionStateSchema>;

export const spanCommandResultSchema = z.object({
  spanId: z.string(),
  revisionId: z.string(),
  text: z.string(),
  state: spanStateSchema,
  approverIds: z.array(z.string()),
  disapproverIds: z.array(z.string()),
  replayed: z.boolean(),
});

export const spanHistorySchema = z.object({
  spanId: z.string(),
  history: z.array(
    z.object({
      kind: z.enum(["revision", "decision", "comment"]),
      at: z.string(),
      userId: z.string().nullable(),
      revisionId: z.string(),
      actorName: z.string().nullable(),
      text: z.string().optional(),
      decision: z.enum(["APPROVE", "DISAPPROVE", "WITHDRAW"]).optional(),
      carriedOver: z.boolean().optional(),
      body: z.string().optional(),
    })
  ),
});

export type SpanHistory = z.infer<typeof spanHistorySchema>;

export const stripSpanSchema = z.object({
  spanId: z.string(),
  ordinal: z.number(),
  startSeconds: z.number(),
  endSeconds: z.number(),
  state: spanStateSchema,
  /** It still wants this person, as the server decides it */
  wantsMe: z.boolean(),
});

export type StripSpan = z.infer<typeof stripSpanSchema>;

export const spanStripSchema = z.object({
  workspaceId: z.string(),
  spans: z.array(stripSpanSchema),
});

export const gapMarkKindSchema = z.enum(["NOTHING_TO_TRANSCRIBE", "SPEECH_MISSING"]);
export type GapMarkKind = z.infer<typeof gapMarkKindSchema>;

/** A stretch no span covers, with its current mark (ADR 0017). */
export const gapSchema = z.object({
  startSample: z.number(),
  endSample: z.number(),
  startSeconds: z.number(),
  endSeconds: z.number(),
  mark: z
    .object({ kind: gapMarkKindSchema, actorKey: z.string(), name: z.string().nullable(), markedAt: z.string() })
    .nullable(),
});

export type GapView = z.infer<typeof gapSchema>;

export const gapListSchema = z.object({
  workspaceId: z.string(),
  gaps: z.array(gapSchema),
});

export const presentPersonSchema = z.object({
  userId: z.string(),
  name: z.string().nullable(),
  spanId: z.string().nullable(),
  ordinal: z.number().nullable(),
  startSeconds: z.number().nullable(),
  editing: z.boolean(),
});

export type PresentPerson = z.infer<typeof presentPersonSchema>;

export const presenceSchema = z.object({
  workspaceId: z.string(),
  people: z.array(presentPersonSchema),
});

export const workStageSchema = z.enum(WORK_STAGES);
export const readerStateSchema = z.enum(READER_STATES);

const stateCountsSchema = z.object({
  needs_attention: z.number(),
  done: z.number(),
  needs_second_approval: z.number(),
  not_reviewed: z.number(),
});

export const overviewItemSchema = z.object({
  work: workStageSchema,
  reader: readerStateSchema,
  recording: z.object({
    audioHash: z.string(),
    title: z.string().nullable(),
    eventId: z.number().nullable(),
    eventTitle: z.string().nullable(),
    locationName: z.string().nullable(),
    dateYear: z.number().nullable(),
    dateMonth: z.number().nullable(),
    dateDay: z.number().nullable(),
    sessionOrdinal: z.number().nullable(),
    sessionCount: z.number().nullable(),
    durationSeconds: z.number(),
  }),
  workspaceId: z.string().nullable(),
  progress: z
    .object({
      spanCount: z.number(),
      totalSeconds: z.number(),
      counts: stateCountsSchema,
      seconds: stateCountsSchema,
    })
    .nullable(),
  mine: z
    .object({
      approved: z.number(),
      disapproved: z.number(),
      waitingOnOthers: z.number(),
      open: z.number(),
    })
    .nullable(),
  touchedByMe: z.boolean(),
  lastActivity: z.object({ at: z.string(), actorName: z.string().nullable() }).nullable(),
  myLastActivityAt: z.string().nullable(),
  contributorNames: z.array(z.string().nullable()),
  present: z.array(
    z.object({ name: z.string().nullable(), startSeconds: z.number().nullable(), editing: z.boolean() })
  ),
  changedSinceReaderPublication: z.number(),
  publication: z
    .object({
      inFlight: z
        .object({
          status: z.enum(["PENDING", "ACTIVATING", "ROLLING_BACK", "SUCCEEDED", "FAILED", "ROLLED_BACK"]),
          error: publicationErrorSchema.nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

export type OverviewItem = z.infer<typeof overviewItemSchema>;

export const correctionOverviewSchema = z.object({
  catalogId: z.string(),
  canPublish: z.boolean(),
  summary: z.object({
    byTab: z.record(z.enum(OVERVIEW_TABS), z.object({ count: z.number(), seconds: z.number() })),
  }),
  workspaces: z.array(overviewItemSchema),
  notStarted: z.object({ total: z.number(), items: z.array(overviewItemSchema) }),
});

export type CorrectionOverview = z.infer<typeof correctionOverviewSchema>;

export const correctionAdminOverviewSchema = correctionOverviewSchema.omit({ canPublish: true }).extend({
  people: z.array(
    z.object({
      name: z.string().nullable(),
      lastActivityAt: z.string(),
      lastAudioHash: z.string(),
      approvedSeconds7d: z.number(),
      approvedSeconds30d: z.number(),
      waitingSeconds: z.number(),
      disputedCount: z.number(),
    })
  ),
  contributors: z.record(
    z.string(),
    z.array(
      z.object({
        name: z.string().nullable(),
        lastActivityAt: z.string(),
        waitingSeconds: z.number(),
      })
    )
  ),
  disputes: z.object({
    total: z.number(),
    items: z.array(
      z.object({
        audioHash: z.string(),
        spanId: z.string(),
        startSeconds: z.number(),
        since: z.string().nullable(),
        objectorNames: z.array(z.string().nullable()),
      })
    ),
  }),
});

export type CorrectionAdminOverview = z.infer<typeof correctionAdminOverviewSchema>;
