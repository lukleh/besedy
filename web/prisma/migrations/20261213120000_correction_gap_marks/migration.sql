-- Marks on stretches of a check that no span covers: rightly without text,
-- or speech the transcript left out (ADR 0017).

-- CreateEnum
CREATE TYPE "TranscriptGapMarkKind" AS ENUM ('NOTHING_TO_TRANSCRIBE', 'SPEECH_MISSING');

-- CreateTable
CREATE TABLE "transcript_gap_mark_event" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "start_sample" INTEGER NOT NULL,
    "end_sample" INTEGER NOT NULL,
    "kind" "TranscriptGapMarkKind",
    "actor_key" TEXT NOT NULL,
    "user_id" TEXT,
    "idempotency_key" VARCHAR(64),
    "sequence" BIGSERIAL NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transcript_gap_mark_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "transcript_gap_mark_event_workspace_id_start_sample_sequenc_idx" ON "transcript_gap_mark_event"("workspace_id", "start_sample", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_gap_mark_event_workspace_id_actor_key_idempotenc_key" ON "transcript_gap_mark_event"("workspace_id", "actor_key", "idempotency_key");

-- AddForeignKey
ALTER TABLE "transcript_gap_mark_event" ADD CONSTRAINT "transcript_gap_mark_event_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "transcript_workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_gap_mark_event" ADD CONSTRAINT "transcript_gap_mark_event_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

