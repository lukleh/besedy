# ADR 0017: Stretches between spans in a transcript check

- **Status:** Superseded by [ADR 0018](0018-correction-gaps-are-pieces.md)
- **Date:** 2026-12-13
- **Canonical references:** [correction data contract](0012-correction-data-contract.md), [source without decoded chunks](0016-correction-source-without-decoded-chunks.md), [transcript correction](0006-transcript-correction.md)

## Context

A check shows only spans, and a span exists only where the voice-activity
detector found speech that the source placed words in. A remote service can
leave whole stretches out: on the 196 live checks of 2026-12-13 there was not
one empty span, while 1,520 stretches of at least 10 s lay between spans (a
median of 6 per check, up to 43), 254 of them longer than a minute and the
longest 19.5 minutes. Some are speech the transcript skipped. Others are a
break, chatter during it, music or silence, which should never be
transcribed. A person could neither hear such a stretch in the check nor say
which it is.

## Decision

**Stretches are computed, not stored.** Span bounds are fixed for the life of
a workspace, so the stretches are too: every run of at least 10 s that no
span covers, before the first span, between two spans, or after the last one
up to the end of the staged audio (read from its WAV header; when the file
cannot be read, the stretch after the last span is not shown). A stretch is
named by the sample it starts at. 10 s is the pause the strip over the
recording already joins into the span before it.

**A stretch shows in the span list where it falls.** It opens in place of the
span, plays in the same single player limited to that stretch, and offers
two buttons: *nothing to transcribe* and *speech missing*. A third clears the
mark.

**A mark is an append-only event.** `transcript_gap_mark_event` stores the
workspace, the stretch's start and end sample, the kind (null clears), the
person, a retry key and the write order. The latest event per stretch is its
mark, whoever made it: one person's word is enough, and anyone who may
correct the check may change or clear it. Setting the mark a stretch already
has, or clearing an unmarked one, records nothing. A mark on a start where no
stretch begins is refused.

**A mark changes no other result.** Publication, search, training export
and the span counts do not read it. The check's list shows how many stretches
are marked and how many miss speech. Missing speech cannot be fixed in the
check, whose spans are frozen; it tells whoever runs transcription which
stretches to fill and start the check again from.

## Consequences

- A workspace that holds gap marks counts as holding human work, so a
  prepare call replaces it only with `archiveHumanWork`.
- The table is correction data under ADR 0012's migration guard.
- Changing the 10 s threshold changes which stretches show; marks of
  stretches that no longer exist stay in the history and are not shown.
