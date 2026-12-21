# Finishing a Gemini Transcript

A Gemini transcript is made in two parts: an automatic step that sends the
audio and saves what comes back, and a manual step that finishes it. This page
says what each part does, which commands run it, and which parts live outside
this repository.

## Automatic: the pipeline

When `gemini-transcribe` is a pipeline workflow (see
[backends.md](backends.md#gemini-transcribe-remote-service)), `run-pipeline`
sends each new staged recording to Gemini with the configured vocabulary. It
stores the service's answer as `response.json` and the transcript built from
it as `transcript.json` (see [Files of a recording](#files-of-a-recording)).
An answer already stored is never requested again: a missing transcript is
built from it. A recording the service could not finish is skipped, and with
nothing stored for it, every later run sends it again; finish it with
[`pieces`](#1-gaps).
If that backend is the search backend
(`RAG_BACKEND_KEY`), the same run updates the search index. Nothing else
happens automatically: the transcript is not checked, corrected or cut.

Until it is finished, readers see that raw transcript.

## Manual: finishing a recording

A person starts this for one recording, usually with an AI agent doing the
reading. It has two jobs, in this order, and produces one thing: the finished
`transcript.json`. Every answer it gets from the service and the review it
applies are kept as files next to the transcript, and the transcript records
which files it was made from.

All commands are `catalog gemini-finish <step> <audio hash>`; add
`--transcripts-root` when the default does not point at the catalog.

### 1. Gaps

The service sometimes leaves out a stretch of speech, loops (writes a block
twice), or fails a whole long recording. Another backend's transcript of the
same audio (default: the configured faster-whisper variant, `--ruler`) shows
where speech is; its text never goes into the Gemini transcript.

- `scan` lists:
  - **hole** (**tail** at the end of the recording): 20 s or more without
    words where the ruler has speech. Send it again with `fill`.
  - **pause**: 45 s or more without words where the ruler is quiet too. Usually
    silence or a break; leave it.
  - **thin**: a 5-minute window with under 60 % of the ruler's words. When the
    service left only a few scattered words there, send it again with
    `replace`.
  - **burst** or **repeat**: the service looped. A song with a chorus repeats
    too, so read it first. A looped block can be removed at `apply` with
    `--drop-repeat`, which accepts only a block that repeats, word for word,
    the words right before it.
  - **squeeze**: words crammed into a second before a pause. Usually only
    timing.

  It suggests the stretch to send for each hole. A hole before the recording's
  first word gets no suggestion: `fill` puts words between two words the
  transcript has, so it cannot place them there.
- `fill --start S --length L` sends that stretch alone to Gemini and shows how
  its words would go into the hole. It also checks how well the clip and the
  transcript agree just before and after the hole (the seams). `--apply`
  writes the result. If a seam disagrees:
  - `--show-seam FROM TO` prints both texts;
  - `--drop-lead N` / `--drop-tail N` leave out words the transcript already
    has;
  - `--seam-checked` accepts joins a person has read.

  `--tail` is for a hole at the end of the recording. What can be checked
  without the answer (the transcript is not cut yet, the stretch lies inside
  the recording and holds a pause of 20 s or more) is checked before anything
  is sent. The answer is kept in
  `requests/<start>-<length>/response.json` and reused, so a dry run and the
  apply cost one request, and a stretch is never sent twice. Fills come before
  the review: `fill` refuses a reviewed transcript.
- `replace --start S --length L --from A --to B` is for a thin stretch: a few
  scattered words where there was much more speech, so there is no empty pause
  for `fill`. It sends the stretch alone and puts its words in place of the
  transcript's words between seconds A and B. The transcript's last word
  before A and first word after B are the joins: each must stand in the answer
  as the same word at about the same time, or nothing is replaced. Choose A
  and B in pauses, with `--show-seam FROM TO` to see both texts. `--apply`
  writes it; the answer is kept and reused like a fill's, and `replace` also
  comes before the review.
- When a stretch comes back nearly empty again, do not force it. Smaller pieces
  have not helped. It is often a break with chatter, which is right to leave
  out. Ask someone to listen.
- `pieces --cuts 0 C1 C2 …` is for a recording the service cannot finish in one
  request:
  - Cut at pauses, about every 20 minutes.
  - Each piece is sent; a failed piece is retried once; two failures in a row
    stop. A cut at or past the end of the recording is refused before anything
    is sent.
  - Each answer is kept under `requests/`, like a fill's, and reused, so a
    piece is never sent twice.
  - `--apply` writes the joined transcript only when the recording has none
    yet; otherwise the answers are kept and nothing is replaced.

### 2. Autocorrection

The text is read for clear errors, and the fixes are applied word for word.

- `review-prepare` writes:
  - the numbered text, one line per segment;
  - a brief per reader: one for the whole text, or one per part over 180 KB.
- A reviewer, today an AI agent, follows each brief and writes its answer. It
  proposes **replacements**: an exact run of words for the same number of
  words, in one segment or in every segment. It lists anything doubtful as
  **unsure**.
- The one exception to the word count is a **merge**: in a named segment, words
  the engine split apart become one word ("jsou náležitost" → "sounáležitost").
  The merged word keeps the first word's start and the last word's end, and its
  letters, without accents, must match the joined words closely; anything else
  that changes the count is skipped. A word is never split or added.
- `review-merge` combines the answers into one review (a draft in the state
  folder). It needs the answer to every brief the text was prepared with:
  - it adds punctuation variants of one-word replacements, and drops the bare
    one when the text only has the word with punctuation;
  - it fits replacements that miss only by punctuation;
  - it reports any replacement that would not apply.
- Read every replacement. `review-unsure "<from>" …` moves guesses to the unsure
  list, together with their punctuation variants.
- `apply`:
  - applies the review to the transcript as it was before any review, and
    stores it as `review.json` next to the transcript;
  - cuts the text into regions of at most 30 s from its own word timings
    (`vad_segments`);
  - checks the cut against the transcript check's own segmentation, and checks
    the schema;
  - writes the transcript.

  Every replacement must apply. `--dry-run` writes nothing. Running `apply`
  again starts from the same files; a review it replaces moves to `previous/`.
- `verify` rebuilds the transcript from its files and compares it with the
  stored one.

The unsure notes stay in `review.json`; they do not reach the transcript check.

### After finishing

- Refresh the text sidecars (`transcript.txt|srt|vtt`), which still hold the
  unfinished text: `catalog export-transcripts` rewrites those older than their
  transcript.
- Update search for the recording:
  `catalog rag-colbert-index --backend gemini-transcribe/<model component> --hash <audio hash>`.
- Creating a transcript check is a separate step. It freezes a snapshot of the
  finished transcript (`POST /api/internal/correction/prepare`, see
  [ADR 0016](adr/0016-correction-source-without-decoded-chunks.md)). People's
  corrections live in the check and never change the transcript. A transcript
  that is finished again later reaches people only through a new check.

## Files of a recording

Like every backend's, the transcript lives at
`<transcripts root>/gemini-transcribe/<model component>/<audio hash>/transcript.json`.
The folder also keeps what it was made from. The service is paid per request,
so an answer is written once and never changed or deleted:

| File | What it is | Written by |
|---|---|---|
| `response.json` | the service's answer for the whole recording | the pipeline |
| `requests/<start>-<length>/response.json` | an answer for a stretch sent again (a fill, a replacement or a piece) | `fill`, `replace`, `pieces` |
| `review.json` | the applied review, with its unsure notes | `apply` |
| `transcript.json` | the transcript everything reads; derived from the files above | the pipeline, `fill`, `replace`, `pieces`, `apply` |
| `previous/` | earlier answers, transcripts and reviews, named with their time; a file there is never replaced | a new pipeline run, `apply` |

An answer (`"format": "gemini-transcribe-response/1"`) holds every timed word
as the service returned it (`word`, `start`, `end`, `language_code`), how many
words came back without timings, and the request: model, language, vocabulary
size and SHA-256, token usage, time and interaction ID. A stretch's answer adds
`clip` (`start`, `length` in seconds of the recording); its word times are
relative to the stretch.

`meta.derivation` in `transcript.json` lists, in order, the steps it was made
by. Each step names the files it read with their SHA-256:

| Step | Reads | Does |
|---|---|---|
| `response` | `response.json` | builds segments from the answer's words |
| `pieces` | each piece's answer, with its start and end | joins the pieces |
| `legacy` | a stored transcript | stands for history made by earlier tools that cannot be replayed |
| `fill` | a stretch's answer, with its options | puts its words into the hole |
| `replace` | a stretch's answer, with the seconds it replaces | puts its words in place of the transcript's between the joins |
| `review` | `review.json`, and the SHA-256 of the text it was written against | applies the replacements (and `drop_repeat`, if any) |
| `cut` | the parameters | cuts the regions (`vad_segments`) |

Anyone can rebuild the transcript from the folder with
`besedy/lib/gemini_finish/derive.py`; `gemini-finish verify` does that. A step
that names a file whose SHA-256 differs fails.

## Where things live

| What | Where |
|---|---|
| The commands and their rules: what a gap is, how a fill or a replaced stretch is checked, how pieces are joined, how replacements apply, how regions are cut | this repository (`besedy/lib/gemini_finish/`, `besedy/commands/catalog/gemini_finish.py`) |
| What the service returned, the applied review, the transcript and how it was made | the recording's transcript folder, see [Files of a recording](#files-of-a-recording) |
| Drafts: the numbered text, the briefs, the reviewers' answers, the merged review before `apply` | `<state home>/gemini-finish/<catalog id>/<audio hash>/` |
| What counts as an error: the review brief, written for the recordings' language, speakers and topics | `gemini-finish/review-brief.md` next to `besedy.toml` (deployment knowledge, not in this repository) |
| Names and terms the service and the reviewer should favour | the file named by the workflow's `vocabulary_file` |
| The operator's runbook and notes about particular recordings | `gemini-finish/` next to `besedy.toml`, by the deployment's choice |

The state home is `$BESEDY_STATE_HOME`, else `$XDG_STATE_HOME/lukleh/besedy`,
else `~/.local/state/lukleh/besedy`.

### The brief template

`review-prepare` fills these markers; the template must contain each:

| Marker | Becomes |
|---|---|
| `@TEXT_FILE@` | the numbered text |
| `@SCOPE@` | how many segments to read, or the reader's part |
| `@VOCABULARY_FILE@` | the vocabulary file |
| `@OUTPUT_FILE@` | where the reviewer writes its answer |
| `@WORK_DIR@` | a scratch folder for the reviewer's own helpers |

The answer is JSON:

```json
{"replacements": [{"segment": 12, "from": "exact words", "to": "same count", "why": "reason"}],
 "unsure": [{"segment": 40, "text": "doubtful words", "note": "what might be wrong"}]}
```

`"segment": "all"` applies a replacement in every segment. The brief, not the
code, says what the reviewer may change. The code only guarantees that no word
is added or moved, and that a word is removed only by a merge of split words.
