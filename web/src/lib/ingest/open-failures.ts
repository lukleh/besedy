import prisma from "@/lib/db";

/**
 * Failed uploads that still wait for somebody, newest first. A later success of
 * the same recording settles a failure: the same decoded audio or, when the run
 * failed before the audio was known, a file of the same name and size. A name
 * alone says little, because recorders number their files from the start again.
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
          AND (
            later.audio_hash = i.audio_hash
            OR (
              i.audio_hash IS NULL
              AND later.original_filename = i.original_filename
              AND later.expected_size_bytes = i.expected_size_bytes
            )
          )
      )
    ORDER BY i.created_at DESC
  `;
  return rows.map(({ id }) => id);
}
