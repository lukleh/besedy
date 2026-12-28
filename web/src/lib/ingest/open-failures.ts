import prisma from "@/lib/db";

/**
 * Failed uploads that still wait for somebody, newest first. Only a later
 * success of the same decoded audio settles a failure. Nothing records that a
 * file was uploaded again, and names and sizes repeat between recordings, so a
 * run that failed before its audio was known waits until somebody removes it.
 * Rejected uploads do not wait: their recording is already in the catalog.
 */
export async function findOpenFailureIds(catalogId: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT i.id
    FROM recording_intake i
    WHERE i.workflow_group_id = ${catalogId}
      AND i.status = 'FAILED'
      AND NOT EXISTS (
        SELECT 1 FROM recording_intake later
        WHERE later.workflow_group_id = i.workflow_group_id
          AND later.status = 'SUCCEEDED'
          AND later.created_at > i.created_at
          AND later.audio_hash = i.audio_hash
      )
    ORDER BY i.created_at DESC
  `;
  return rows.map(({ id }) => id);
}
