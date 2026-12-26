# Finishing a Gemini Transcript

The pipeline sends a recording to Gemini and stores the answer and a transcript built from
it. That transcript is raw: Gemini sometimes leaves out speech or loops. Until a person
finishes it, readers see it as it is. This page is the procedure; `catalog gemini-finish
<step> --help` describes the options, and `besedy/lib/gemini_finish/` the mechanics.

The service is paid per request, so every answer is kept and reused, and none is ever
overwritten or deleted. A dry run of `fill`, `replace` or `pieces` already
sends the audio and costs money, for `pieces` once per piece. `--apply` with the same
times reuses the stored answers.

## 1. Gaps

Another backend's transcript of the same audio (the "ruler") shows where there is speech.
Its text never goes into the Gemini transcript. `scan` lists what to look at:

- **hole** or **tail**: words are missing where the ruler has speech. Send the stretch
  again with `fill`.
- **pause**: the ruler is quiet too. Usually a break; leave it.
- **thin**: far fewer words than the ruler. If only a few scattered words are there, use
  `replace`.
- **burst** or **repeat**: the service looped. A song with a chorus repeats too, so read
  it first. Remove a loop with `--drop-repeat` at `apply`.
- **squeeze**: words crammed in before a pause. Usually only the timing is wrong.

When you send a stretch again:

- `fill` checks that the new text and the transcript agree just before and after the hole.
  If they do not, read both with `--show-seam`, then drop duplicate words with
  `--drop-lead` and `--drop-tail`, or accept the join with `--seam-checked`.
- For `replace`, choose `--from` and `--to` in pauses. The words at both joins must be the
  same in both texts.
- If a stretch comes back nearly empty again, do not force it; smaller pieces have not
  helped. It is often a break with chatter, which is right to leave out. Ask someone to
  listen.
- `pieces` is for a recording the service cannot finish at all. Cut it at pauses, about
  every 20 minutes.

Finish the gaps before the review: a reviewed transcript cannot be filled.

## 2. Autocorrection

1. `review-prepare` writes the numbered text and a brief per reader.
2. A reviewer, today an AI agent, follows each brief and writes its answer. It may only
   replace words one for one, or join a word the engine split apart. Anything doubtful
   goes on the unsure list.
3. `review-merge` combines the answers.
4. **Read every replacement.** Move guesses away with `review-unsure`.
5. `apply` (first with `--dry-run`), then `verify`.

The brief decides what counts as an error. It is knowledge about the deployment's
speakers and topics, so it lives next to `besedy.toml`, in
`gemini-finish/review-brief.md`, and not in this repository. The operator's runbook and
notes about particular recordings can live in the same folder. The markers it must contain
are listed in `besedy/lib/gemini_finish/review.py`. Names and terms belong in the
workflow's `vocabulary_file`.

## After finishing

- Refresh the text files with `catalog export-transcripts`.
- Update search:
  `catalog rag-colbert-index --backend gemini-transcribe/<model component> --hash <audio hash>`.
- Create a transcript check separately
  ([ADR 0016](adr/0016-correction-source-without-decoded-chunks.md)). It freezes a copy,
  so finishing the transcript again later reaches people only through a new check.

## Files of a recording

Everything a transcript was made from stays in its folder, and
`besedy/lib/gemini_finish/derive.py` can rebuild it from there. Do not edit or delete
these files. The drafts of a review are outside, under
`<state home>/gemini-finish/<catalog id>/<audio hash>/`.
