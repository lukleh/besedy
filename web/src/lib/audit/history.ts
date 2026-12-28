import { Prisma } from "@/generated/prisma/client";
import { AuditAction } from "@/generated/prisma/enums";
import prisma from "@/lib/db";
import { formatHistoryPlace, type HistoryPlace } from "./history-place";
import { mapAuditLogToListItem, type AuditListItem } from "./model";

/** What the history leaves out unless asked: signing in and reading. A refused sign-in stays. */
const NOT_CHANGES: AuditAction[] = [
  "AUDIO_STREAMED",
  "AUDIO_DOWNLOADED",
  "TRANSCRIPT_VIEWED",
  "TRANSCRIPT_DOWNLOADED",
  "TRANSCRIPT_ORIGINAL_DOWNLOADED",
  "CATALOG_VIEWED",
  "LOGIN",
  "LOGOUT",
  "ACCESS_DENIED",
  "SUPERADMIN_ACCESS",
];

/** Whom or what an entry is about, in words a person knows. */
export interface HistorySubject {
  person?: string;
  place?: HistoryPlace;
  /** It was about a person, but nothing says any more who that was. */
  isDeletedPerson?: boolean;
  /** When there is no person and no place: a file name or a title. */
  text?: string;
  uploadFailed?: boolean;
}

export type HistoryEntry = AuditListItem & { subject: HistorySubject };

export interface HistoryQuery {
  /** Only these actions, whatever they are. */
  actions: AuditAction[];
  /** With signing in and reading. Played audio is so much that it is only shown on its own, by its action. */
  all: boolean;
  search: string;
  from: Date | null;
  /** The last entry already shown. */
  before: string | null;
  limit: number;
}

const placeSelect = {
  location: { select: { name: true } },
  dateYear: true,
  dateMonth: true,
  dateDay: true,
} as const;

function toPlace(row: {
  location: { name: string } | null;
  dateYear: number | null;
  dateMonth: number | null;
  dateDay: number | null;
}): HistoryPlace | undefined {
  if (!row.location && !row.dateYear) return undefined;
  return {
    name: row.location?.name ?? null,
    year: row.dateYear,
    month: row.dateMonth,
    day: row.dateDay,
  };
}

export async function getHistory(query: HistoryQuery): Promise<{ logs: HistoryEntry[]; hasMore: boolean }> {
  const { actions, all, search, from, before, limit } = query;
  const conditions = [
    actions.length > 0
      ? Prisma.sql`action = ANY(${actions}::"AuditAction"[])`
      : Prisma.sql`action <> ALL(${all ? ["AUDIO_STREAMED"] : NOT_CHANGES}::"AuditAction"[])`,
  ];
  if (from) conditions.push(Prisma.sql`created_at >= ${from}`);
  // From the last entry, not by a count: new entries would push old ones onto the next page.
  if (before) {
    conditions.push(
      Prisma.sql`(created_at, id) < (SELECT last.created_at, last.id FROM audit_log last WHERE last.id = ${before})`
    );
  }
  if (search) conditions.push(await matchesSearch(search));

  const found = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id
    FROM audit_log
    WHERE ${Prisma.join(conditions, " AND ")}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit + 1}
  `);
  const rows = await prisma.auditLog.findMany({
    where: { id: { in: found.slice(0, limit).map(({ id }) => id) } },
    include: { user: { select: { id: true, name: true, email: true, image: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return { logs: await withSubjects(rows.map(mapAuditLogToListItem)), hasMore: found.length > limit };
}

/** Without accents, because names are often typed that way. */
function searchable(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Entries by or about the people, and about the events, that the text fits. */
async function matchesSearch(search: string): Promise<Prisma.Sql> {
  const wanted = searchable(search);
  const [users, events, intakes] = await Promise.all([
    prisma.user.findMany({ select: { id: true, name: true, email: true } }),
    prisma.catalogEvent.findMany({ select: { id: true, ...placeSelect } }),
    prisma.recordingIntake.findMany({ select: { id: true, ...placeSelect } }),
  ]);
  const people = users.filter(({ name, email }) =>
    [name, email].some((text) => searchable(text ?? "").includes(wanted))
  );
  const isWanted = (row: Parameters<typeof toPlace>[0]) => {
    const place = toPlace(row);
    return !!place && ["cs", "en"].some((locale) =>
      searchable(formatHistoryPlace(place, locale)).includes(wanted)
    );
  };
  const eventIds = events.filter(isWanted).map(({ id }) => id);
  const recordings = await prisma.catalogEventRecording.findMany({
    where: { eventId: { in: eventIds } },
    select: { audioHash: true },
  });

  const userIds = people.map(({ id }) => id);
  const emails = people.flatMap(({ email }) => email ?? []);
  const resourceIds = [
    ...userIds,
    ...recordings.map(({ audioHash }) => audioHash),
    ...intakes.filter(isWanted).map(({ id }) => id),
  ];
  // The label is the e-mail address or the file name, as it was at that time.
  const label = Prisma.sql`details #>> '{audit,subjectSnapshot,label}'`;
  return Prisma.sql`(
    user_id = ANY(${userIds}::text[])
    OR resource_id = ANY(${resourceIds}::text[])
    OR details ->> 'targetUserId' = ANY(${userIds}::text[])
    OR ${label} = ANY(${emails}::text[])
    OR strpos(lower(${label}), ${search.toLowerCase()}) > 0
    OR (resource = 'event_artwork' AND details ->> 'eventId' = ANY(${eventIds.map(String)}::text[]))
  )`;
}

const PERSON_RESOURCES = ["user", "catalog_access", "portal_admission", "pending_catalog_grant"];

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function isRecordingHash(id: string | null): id is string {
  return !!id && /^[0-9a-f]{64}$/.test(id);
}

async function withSubjects(logs: AuditListItem[]): Promise<HistoryEntry[]> {
  // An entry written down without an address has an ID for a label, which says nothing to a person.
  const address = ({ details, target }: AuditListItem) =>
    [details?.targetEmail, details?.email, target?.label].map(text).find((value) => value?.includes("@"));
  const aboutPerson = (log: AuditListItem) =>
    PERSON_RESOURCES.includes(log.resource)
      ? {
          id: text(log.details?.targetUserId) ?? (log.resource === "user" ? log.resourceId : null),
          email: address(log),
        }
      : null;
  // A refused look at a cover has the event for its resource.
  const eventIdOf = ({ resource, resourceId, details }: AuditListItem) =>
    resource === "event_artwork" ? Number(details?.eventId ?? resourceId) || null : null;
  const people = logs.flatMap((log) => aboutPerson(log) ?? []);
  const hashes = logs.flatMap(({ resourceId }) => (isRecordingHash(resourceId) ? resourceId : []));

  const [users, events, eventRecordings, recordings, intakes] = await Promise.all([
    prisma.user.findMany({
      where: {
        OR: [
          { id: { in: people.flatMap(({ id }) => id ?? []) } },
          { email: { in: people.flatMap(({ email }) => email ?? []) } },
        ],
      },
      select: { id: true, name: true, email: true },
    }),
    prisma.catalogEvent.findMany({
      where: {
        id: { in: logs.flatMap((log) => eventIdOf(log) ?? []) },
      },
      select: { id: true, ...placeSelect },
    }),
    prisma.catalogEventRecording.findMany({
      where: { audioHash: { in: hashes } },
      select: { audioHash: true, event: { select: placeSelect } },
    }),
    prisma.audioMetadata.findMany({
      where: { audioHash: { in: hashes } },
      select: { audioHash: true, title: true, ...placeSelect },
    }),
    prisma.recordingIntake.findMany({
      where: {
        id: {
          in: logs.flatMap(({ resource, resourceId }) =>
            resource === "recording_intake" && resourceId ? resourceId : []
          ),
        },
      },
      select: { id: true, status: true, ...placeSelect },
    }),
  ]);

  const subjectOf = (log: AuditListItem): HistorySubject => {
    if (isRecordingHash(log.resourceId)) {
      const hash = log.resourceId;
      const event = eventRecordings.find(({ audioHash }) => audioHash === hash)?.event;
      const recording = recordings.find(({ audioHash }) => audioHash === hash);
      return {
        place: (event && toPlace(event)) ?? (recording && toPlace(recording)),
        text: recording?.title ?? undefined,
      };
    }
    // Signing in is about nobody else. A refused address is told as it was, whoever has it now.
    if (log.resource === "auth") {
      return log.action === "LOGIN_FAILED" ? { person: text(log.details?.email) } : {};
    }
    const person = aboutPerson(log);
    if (person) {
      const user = users.find(({ id, email }) => id === person.id || (!!email && email === person.email));
      // Neither is accepting one's own invitation.
      if (user && user.id === log.userId) return {};
      const name = user?.name ?? user?.email ?? person.email;
      return name ? { person: name } : { isDeletedPerson: true };
    }
    if (log.resource === "event_artwork") {
      const event = events.find(({ id }) => id === eventIdOf(log));
      return { place: event && toPlace(event) };
    }
    if (log.resource === "recording_intake") {
      const intake = intakes.find(({ id }) => id === log.resourceId);
      return {
        place: intake && toPlace(intake),
        text: log.target?.label,
        uploadFailed:
          log.action === "RECORDING_INGEST_REQUESTED" &&
          (intake?.status === "FAILED" || intake?.status === "REJECTED"),
      };
    }
    return {};
  };
  return logs.map((log) => ({ ...log, subject: subjectOf(log) }));
}
