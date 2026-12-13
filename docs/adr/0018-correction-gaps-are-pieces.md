# ADR 0018: A gap between segments is a piece of the check

- **Status:** Proposed
- **Date:** 2026-12-13
- **Supersedes:** [ADR 0017](0017-correction-stretches-between-spans.md)
- **Canonical references:** [correction data contract](0012-correction-data-contract.md), [transcript correction](0006-transcript-correction.md), [source without decoded chunks](0016-correction-source-without-decoded-chunks.md)

## Context

ADR 0017 made the stretches a transcript leaves out visible in a check: at
least 10 s between two segments, before the first or after the last. It kept
them a thing of their own. They were computed and never stored, named by the
sample they start at, and each carried one mark that any one person could set:
"nothing to transcribe" or "speech missing".

Within a day that separateness showed as the problem. A gap had none of what a
segment has: no note, no history, no link to share, no second pair of ears, no
place in the progress, in "waiting for you" or among the pieces a colleague is
working on. It had its own screen, its own buttons, its own endpoint, its own
table and its own rules, each a second statement of something the check
already does for segments.

A gap is not a different kind of thing. It is a stretch of the recording the
model wrote nothing for. A segment the model wrote nothing for already exists
in a check and is handled by the ordinary workflow: two people approve its
empty text, or one of them writes what was said.

## Decision

A check is made of **pieces**. A piece is a row of `transcript_span` and is
either a **segment**, cut from the speech the source transcribed, or a
**gap**, a stretch of at least 10 s that no segment covers. `kind` says which.
Everything a segment can do, a gap can do, through the same code: text
revisions, approvals and disapprovals, notes, flags, history, the share link,
presence, progress, resume and publication.

1. **Stored, at the start.** Starting a workspace stores its gaps with its
   segments, in one order: `ordinal` is the position in the recording over
   both kinds. A gap is its bounds and nothing else: empty machine text, no
   machine words, no speech regions, no chunk. The rule that finds gaps is
   unchanged from ADR 0017 (`MIN_GAP_SECONDS = 10`, including before the first
   segment and after the last, whose end is the staged audio's length).
   Shorter pauses stay uncovered, as before.
2. **Two approvals, like any piece.** A gap is done when two people approve
   its current text. Approving the empty text says "nothing here belongs in
   the transcript". A gap counts in the progress and has to be done before a
   check can be published.
3. **A text box, like any piece.** Nobody is asked to fill it. Text written
   into a gap is an ordinary edit and is published as one segment over the
   gap's range.
4. **No listening gate.** A segment can be approved only after most of its
   speech was heard, because training reads that approval as "this text is
   what is said here". A gap has no speech regions and no text to follow, so
   the gate does not apply. What was played of the gap is still measured
   against its whole range and stored with the decision.
5. **"Transcription missing" is a flag on any piece.** `TRANSCRIPTION_MISSING`
   joins the flags on a piece's audio and replaces the "speech missing" mark.
   It says that something here belongs in the transcript and is not in it,
   without claiming every sound deserves transcribing. Like the other flags it
   does not change a piece's state; the list shows it.
6. **Where a gap stays a gap.**
   - *Length.* A segment is at most 30 s of speech. A gap is one piece however
     long it is: cutting a break into thirty-second pieces would multiply work
     nobody needs.
   - *Training.* The training export leaves gaps out, whatever their state or
     text. A gap approved empty would otherwise teach "silence" over a break's
     chatter, and text typed into one has no speech regions.
   - *Publication.* Every piece is in a publication's manifest. A gap approved
     with no text is left out of the rendered transcript, so a published
     transcript is what it was before gaps were pieces rather than gaining
     segments of several empty minutes.
   - *Integrity.* The nightly check compares the stored segments with a fresh
     cut of the frozen source, as before, and the stored gaps with the ones
     between those segments in the staged audio.
   - *Database.* A check constraint keeps a segment's rules as they were and
     requires a gap to have no chunk, no regions, no words and no machine
     text.

## Existing checks

Live workspaces were started without stored gaps. The migration only extends
the tables. `npm run correction:store-gaps` then stores each live workspace's
gaps once, in one transaction per workspace under its lock.

Marks made under ADR 0017 are not converted. The tool lists the ones still
standing, and a person says the same again on the gap: an approval for
"nothing to transcribe", the flag for "speech missing". Converting them was
built and dropped: writing an old mark as a new approval can land after
somebody's objection and lift it, and guarding against that cost more than
the marks were worth. Production had none on the day of the change.

Storing gaps in the middle of a check moves the segments after them to later
positions, so the tool **renumbers `transcript_span.ordinal`** in that
workspace. ADR 0012 forbids rewriting correction rows. This is the one
exception, and it is narrow:

- the ordinal holds no human work. It is the order of the pieces in the
  recording, which their sample bounds give again at any time;
- no text, revision, decision, comment, flag or boundary is touched, and every
  segment keeps its id, so links, drafts and history stay valid;
- the transaction commits only if the pieces come out numbered from zero
  without a hole in the order of their start samples, with the same segments
  in the same order.

It is done by a tool and not by a migration because the gap after the last
segment needs the staged audio's length, which SQL cannot read; the migration
guard keeps refusing any migration that rewrites correction rows.

The tool leaves a workspace alone while a publication of it is in progress,
because that publication holds a snapshot of the pieces; it is run again
afterwards. A last segment may end up to a second after the staged audio
does, since the voice-activity detector pads its last window; such a check
has no gap after it.

`transcript_gap_mark_event` stayed, unread by the application, until the
cutover was done; the tool read it for its list.

The cutover ran on production on 2026-12-13: 185 of 196 live checks gained
1,565 gaps, none failed, and no marks were standing. The tool was then
removed, and migration `20261213190000_drop_correction_gap_marks` drops the
marks table and its enum. It refuses to run while the table holds a row.

## Consequences

- Every live check gains pieces, and work: on 2026-12-13 that was 1,565 gaps
  over 196 checks, each needing two approvals. A check whose segments are all
  done is no longer finished until its gaps are.
- Progress is weighted by duration, so a seven-minute break weighs as much as
  some fifteen segments. Finishing it takes two clicks by two people.
- "Piece 37 of 590" counts gaps; the totals grow.
- A check that was published before its gaps were stored shows as edited
  since publication, by as many pieces as it gained gaps, and is offered for
  publishing again once they are done. The new publication's manifest then
  records the approved gaps; its text is the same unless somebody wrote into
  one.
- A gap can be approved without being played. That is deliberate (point 4),
  and the stored decision says how much was heard.
- A gap that holds real speech can be transcribed by hand, flagged, or left
  for a refill of the source; a refill makes a new workspace, as before.
- One bar colour marks a gap nobody has decided on. A decided gap takes the
  colour of its state.

## Alternatives considered

- **Keep gaps computed and give them their own notes, history, approvals and
  links.** Every one of those would be built a second time and kept in step
  with the first. Rejected: it is the special case this decision removes.
- **Order pieces by start sample and leave ordinals alone.** No row would be
  rewritten, but every query that orders, pages or positions by ordinal would
  need a computed rank, and a stored ordinal that no longer means position
  would mislead the next reader. Rejected for one verified renumbering.
- **One approval for a gap.** Simpler for a break, but a gap can hold speech
  the transcript should have, and the second person is who catches a wrong
  "nothing here". Rejected in favour of one rule for all pieces.
- **Cut a gap into pieces of at most 30 s.** Uniform length, many times the
  rows and the clicks for audio nobody means to transcribe. Rejected.
