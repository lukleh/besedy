-- ADR 0018: marks on stretches between spans (ADR 0017) were replaced by
-- gaps stored as pieces, which carry approvals and flags like any piece.
-- The marks were not converted; a table that still holds any is somebody's
-- work, so this refuses to drop it. Say each mark again on its gap in the
-- check, delete the rows by hand, mark this migration rolled back
-- (`prisma migrate resolve --rolled-back`), and deploy again.
LOCK TABLE "transcript_gap_mark_event" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "transcript_gap_mark_event") THEN
    RAISE EXCEPTION 'Refusing to drop transcript_gap_mark_event: it still holds marks';
  END IF;
END $$;

-- DropTable
DROP TABLE "transcript_gap_mark_event";

-- DropEnum
DROP TYPE "TranscriptGapMarkKind";
