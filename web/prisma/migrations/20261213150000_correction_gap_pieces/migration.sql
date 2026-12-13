-- ADR 0018: a gap between segments is a piece of the check like a segment,
-- stored in the same table. This migration only extends the tables: existing
-- rows are segments, and no row is rewritten. The gaps of live checks are
-- stored afterwards by `npm run correction:store-gaps`.

-- CreateEnum
CREATE TYPE "TranscriptSpanKind" AS ENUM ('SEGMENT', 'GAP');

-- AlterEnum
ALTER TYPE "TranscriptSpanFlagKind" ADD VALUE 'TRANSCRIPTION_MISSING';

-- AlterTable
ALTER TABLE "transcript_span" ADD COLUMN     "kind" "TranscriptSpanKind" NOT NULL DEFAULT 'SEGMENT',
ALTER COLUMN "chunk_ordinal" DROP NOT NULL,
ALTER COLUMN "first_region_index" DROP NOT NULL,
ALTER COLUMN "last_region_index" DROP NOT NULL;

-- A segment keeps every rule it had. A gap has no chunk, no speech regions,
-- no machine words and no machine text: it is only its bounds.
ALTER TABLE "transcript_span" DROP CONSTRAINT "transcript_span_contract_check";
ALTER TABLE "transcript_span" ADD CONSTRAINT "transcript_span_contract_check" CHECK (
  "start_sample" >= 0 AND "end_sample" > "start_sample"
  AND jsonb_typeof("speech_regions") = 'array'
  AND jsonb_typeof("machine_words") = 'array'
  AND (
    (
      "kind" = 'SEGMENT'
      AND "chunk_ordinal" IS NOT NULL AND "chunk_ordinal" >= 0
      AND "first_region_index" IS NOT NULL AND "first_region_index" >= 0
      AND "last_region_index" IS NOT NULL AND "last_region_index" >= "first_region_index"
      AND jsonb_array_length("speech_regions") > 0
    )
    OR (
      "kind" = 'GAP'
      AND num_nulls("chunk_ordinal", "first_region_index", "last_region_index") = 3
      AND jsonb_array_length("speech_regions") = 0
      AND jsonb_array_length("machine_words") = 0
      AND "original_text" = ''
    )
  )
);
