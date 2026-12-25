import type { PrismaClient } from "@/generated/prisma/client";

type EventNotificationClient = {
  user: Pick<PrismaClient["user"], "findMany">;
  eventNotification: Pick<
    PrismaClient["eventNotification"],
    "findMany" | "createMany"
  >;
};

export interface CreateEventNotificationsInput {
  catalogId: string;
  eventId: number;
  title: string | null;
}

export interface CreateEventNotificationsResult {
  created: number;
  recipientUserIds: string[];
}

export async function createEventNotifications(
  client: EventNotificationClient,
  input: CreateEventNotificationsInput
): Promise<CreateEventNotificationsResult> {
  // Admins see every catalog without a grant of their own.
  const recipients = await client.user.findMany({
    where: {
      status: "ACTIVE",
      OR: [
        { catalogAccess: { some: { catalogId: input.catalogId, status: "ACTIVE" } } },
        { isAdmin: true },
        { isSuperadmin: true },
      ],
    },
    select: { id: true },
  });

  const candidateUserIds = recipients.map((recipient) => recipient.id);
  if (candidateUserIds.length === 0) {
    return { created: 0, recipientUserIds: [] };
  }

  const existing = await client.eventNotification.findMany({
    where: {
      catalogId: input.catalogId,
      eventId: input.eventId,
      userId: { in: candidateUserIds },
    },
    select: { userId: true },
  });

  const existingUserIds = new Set(existing.map((notification) => notification.userId));
  const recipientUserIds = candidateUserIds.filter((userId) => !existingUserIds.has(userId));
  if (recipientUserIds.length === 0) {
    return { created: 0, recipientUserIds: [] };
  }

  const result = await client.eventNotification.createMany({
    data: recipientUserIds.map((userId) => ({
      userId,
      catalogId: input.catalogId,
      eventId: input.eventId,
      title: input.title,
    })),
    skipDuplicates: true,
  });

  return {
    created: result.count,
    recipientUserIds,
  };
}
