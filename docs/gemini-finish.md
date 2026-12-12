# Finishing a Gemini Transcript

A Gemini transcript is made in two parts: an automatic step that sends the
audio and saves what comes back, and a manual step that finishes it. This page
says what each part does, which commands run it, and which parts live outside
this repository.

## Automatic: the pipeline

When `gemini-transcribe` is a pipeline workflow (see
[backends.md](backends.md#gemini-transcribe-remote-service)), `run-pipeline`
sends each new staged recording to Gemini with the configured vocabulary and
saves the transcript as it came back. If that backend is the search backend
(`RAG_BACKEND_KEY`), the same run updates the search index. Nothing else
happens automatically: the transcript is not checked, corrected or cut.

Until it is finished, readers see that raw transcript.

## Manual: finishing a recording

A person starts this for one recording, usually with an AI agent doing the
reading. It has two jobs, in this order, and produces one thing: the finished
`transcript.json`, written in place.

All commands are `catalog gemini-finish <step> <audio hash>`; add
`--transcripts-root` when the default does not point at the catalog.

### 1. Gaps

The service sometimes leaves out a stretch of speech, loops (writes a block
twice), or fails a whole long recording. Another backend's transcript of the
same audio (default: the configured faster-whisper variant, `--ruler`) shows
where speech is; its text never goes into the Gemini transcript.

- `scan` lists:
  - **hole**: 20 s or more without words where the ruler has speech. Send it
    again.
  - **pause**: 45 s or more without words where the ruler is quiet too. Usually
    silence or a break; leave it.
  - **thin**: a 5-minute window with under 60 % of the ruler's words.
  - **burst** or **repeat**: the service looped. A song with a chorus repeats
    too, so read it first. A looped block can be removed at `apply` with
    `--drop-repeat`, which accepts only a block that repeats, word for word,
    the words right before it.
  - **squeeze**: words crammed into a second before a pause. Usually only
    timing.

  It suggests the stretch to send for each hole.
- `fill --start S --length L` sends that stretch alone to Gemini and shows how
  its words would go into the hole. It also checks how well the clip and the
  transcript agree just before and after the hole (the seams). `--apply`
  writes the result. If a seam disagrees:
  - `--show-seam FROM TO` prints both texts;
  - `--drop-lead N` / `--drop-tail N` leave out words the transcript already
    has;
  - `--seam-checked` accepts joins a person has read.

  `--tail` is for a hole at the end of the recording. An answer is saved and
  reused, so a dry run and the apply cost one request.
- When a stretch comes back nearly empty again, do not force it. Smaller pieces
  have not helped. It is often a break with chatter, which is right to leave
  out. Ask someone to listen.
- `pieces --cuts 0 C1 C2 …` is for a recording the service cannot finish in one
  request:
  - Cut at pauses, about every 20 minutes.
  - Each piece is sent; a failed piece is retried once; two failures in a row
    stop.
  - The pieces are joined into `joined.json`.
  - `--apply` writes it only when the recording has no transcript yet.

### 2. Autocorrection

The text is read for clear errors, and the fixes are applied word for word.

- `review-prepare` writes:
  - the numbered text, one line per segment;
  - a brief per reader: one for the whole text, or one per part over 180 KB.
- A reviewer, today an AI agent, follows each brief and writes its answer. It
  proposes **replacements**: an exact run of words for the same number of
  words, in one segment or in every segment. It lists anything doubtful as
  **unsure**.
- `review-merge` combines the answers into `review.json`:
  - it adds punctuation variants of one-word replacements;
  - it fits replacements that miss only by punctuation;
  - it reports any replacement that would not apply.
- Read every replacement. `review-unsure "<from>" …` moves guesses to the unsure
  list.
- `apply`:
  - applies the review to the transcript as it was before any review;
  - cuts the text into regions of at most 30 s from its own word timings
    (`vad_segments`);
  - checks the cut against the transcript check's own segmentation, and checks
    the schema;
  - writes the transcript.

  Every replacement must apply. `--dry-run` writes nothing. Running `apply`
  again starts from the same pre-review copy.

The transcript records what was done:

- `meta.filled_holes`, `meta.assembled_from_pieces`;
- `meta.generation_params.review` (counts and the review's SHA-256);
- `meta.generation_params.segmentation`, `removed_repeats`.

The unsure notes stay in `review.json`; they do not reach the transcript check.

### After finishing

- Update search for the recording:
  `catalog rag-colbert-index --backend gemini-transcribe/<model component> --hash <audio hash>`.
- Creating a transcript check is a separate step. It freezes a snapshot of the
  finished transcript (`POST /api/internal/correction/prepare`, see
  [ADR 0016](adr/0016-correction-source-without-decoded-chunks.md)). People's
  corrections live in the check and never change the transcript. A transcript
  that is finished again later reaches people only through a new check.

## Where things live

| What | Where |
|---|---|
| The commands and their rules: what a gap is, how a fill is checked, how replacements apply, how regions are cut | this repository (`besedy/lib/gemini_finish/`, `besedy/commands/catalog/gemini_finish.py`) |
| Working files per recording: the untouched transcript, stretches sent again, the pre-review copy, the review with its unsure notes | `<state home>/gemini-finish/<catalog id>/<audio hash>/` |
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
is added, removed or moved.
