# ADR 0016: Transcript check on a source without decoded chunks

- **Status:** Proposed
- **Date:** 2026-12-11
- **Canonical references:** [correction data contract](0012-correction-data-contract.md), [transcript correction](0006-transcript-correction.md), [remote transcription service](0015-remote-transcription-service.md), [segmentation contract](../web/data-and-database.md#correction-segmentation-contract)

## Context

ADR 0012 cuts correction spans from the chunks faster-whisper decoded, read
from `clip_timestamps` in the frozen source. That made faster-whisper the only
possible source of a workspace. A remote service (ADR 0015) returns words with
timings and nothing else, so a recording could not be checked on its
transcript, however good.

Cutting spans from the words alone was tried and dropped. On 17 recordings
(47 hours) from one such service, 96% of the words end exactly where the next
one begins: the output records no pauses, so word times cannot stand in for a
voice-activity detector. The same data shows that word *starts* are reliable.
They run a steady 0.14 s later than faster-whisper's, 99.6% fall inside a VAD
region of the same audio, and 99.9% of the words both engines wrote land in
the same span.

## Decision

**The audio is cut the same way for every source.** The VAD regions of the
staged audio, the chunks packed from them and the spans inside each chunk are
exactly those of ADR 0012. The segmentation version and its parameters do not
change, and no stored workspace is affected.

**A source without decoded chunks carries the regions as `vad_segments`.**
This is the canonical transcript's existing top-level field: time ranges in
seconds, here the regions the same VAD finds in the same staged audio. A
source that records `clip_timestamps` is still read from there, and its
segments are still its chunks.

**Only the text is placed differently.** The segments of such a source are
sentences, not chunks. Every word of the transcript goes to the region holding
its start, else the nearest region, the earlier on a tie; a word without a
time stays with the word before it. A span's text is its words joined by
spaces. A segment that has text and no words is refused, because its text
could not be placed and would be lost. The start is used because the end may be stretched across a pause. For
the same reason the web stores each machine word's times inside its region.

**A span may be empty.** Speech the source wrote nothing for keeps its spans,
as for a decoded source. On the measured recordings the remote service skipped
whole stretches of speech (20 of 30 seconds to 8 minutes); they appear in the
check as empty spans a corrector can fill, instead of going unnoticed.

**A host job may start a workspace from a named source.**
`POST /api/internal/correction/prepare`, authorized by the job-service secret,
runs the ordinary start (eligibility, guide revision, frozen copy, staged-audio
identity, spans) on the transcript of the backend it names instead of the
default one. It records no person as the starter, and so asks for no
contributor consent: the imported revisions are machine text without an
author. If a live workspace built on another source exists, the call is
refused unless it gives a reason; the old workspace is then archived, with
that reason and no person, in the same database transaction that creates the
new one. Either both happen or neither does, so a failed start never leaves
the recording without its workspace. A workspace that backs a publication is never archived this
way (ADR 0006).

## Consequences

- Chunk audio rebuilt for training is what faster-whisper would be given for
  that recording, whichever engine wrote the text. The training export and the
  nightly integrity check need no second code path.
- The integrity check proves, as before, that the stored spans are the cut of
  the frozen source. For a source with `vad_segments` it cannot prove that
  those regions are what a VAD found; that is the writer's responsibility.
- qwen3-asr already writes `vad_segments`: the regions it cut the audio into,
  which are its own split and not always what the VAD found (a recording
  without detected speech is one region). Its transcripts were refused as a
  source and can now be named in a prepare call. A region longer than 30 s is
  still refused. Nothing starts from such a transcript unless an operator
  names it.
- A workspace no longer implies that its source model decoded the chunks.
  Evaluation that compares a model with `machine_text` compares it with the
  source backend's text, as named in each export row.
- People still start a check from the default transcript; choosing a source
  is an operator's act.

## Amendment: words outside detected speech, and preparing a source again

The first workspaces built this way showed text in the wrong span, for two
reasons.

**The service writes speech the VAD did not mark.** Quiet questions from the
audience are in its transcript although no region covers them. Sent to the
nearest region, those words appeared in a span whose audio does not hold them.
On three recordings this was 0.1%, 0.3% and 3.4% of the words, and up to 11%
of the spans. A decoded source cannot have such words: the model is only given
the regions.

**The service's word times are sometimes wrong.** Runs of words share one
time, and stretches run several seconds late: of the words faster-whisper
wrote as well, 4 to 5% were more than a second from faster-whisper's time for
them, some by 25 s.

The decision is amended as follows.

- **A word that starts more than one second from every region goes to no
  span,** and neither do the untimed words after it. Up to a second, it still
  goes to the nearest region, which covers a late or early time at a region's
  edge. That speech is then not part of the check, exactly as for a decoded
  source. The frozen source still holds the words. This changes where the
  words of a source without decoded chunks are placed and nothing about the
  audio cut, so the segmentation version stays; workspaces built on such a
  source before the change are prepared again.
- **Word times are the writer's responsibility,** like the regions. The cut
  trusts each word's start. Whoever supplies `vad_segments` may also correct
  the word times, for example from another transcript of the same audio; the
  cut does not look at a second transcript.
- **A prepare call with a reason replaces the live workspace whatever it was
  built on,** including the same source prepared again after the transcript
  or the placement rule changed. Without a reason an existing workspace still
  refuses the call. A workspace that holds anything a person did (text,
  decisions, comments, flags) is replaced only when the call says so
  explicitly, so a batch that is run twice cannot archive work by mistake.
- **The nightly integrity check also compares each span's original text** with
  a fresh cut of the frozen source. Comparing the audio cut alone would not
  notice a workspace built with an older placement rule.

## Not decided here

- Which backend writes `vad_segments`, and when. The remote worker does not
  run a VAD yet; until it does, an operator supplies the regions.
- A review pass over a machine transcript before people see it.
- Making a remote backend the default transcript for readers and search.
