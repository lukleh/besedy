# Data Model

On-disk contracts of the pipeline. The web database is in
[web/data-and-database.md](web/data-and-database.md).

## Identifiers and Terminology

| Term | Definition |
|------|------------|
| **Audio hash** | SHA-256 of decoded signed 16-bit PCM audio (`pcm-s16le-16000hz-mono-sha256-v1`, 64 hex chars). Ignores container metadata, so the same decoded audio has the same hash in every file. The recording's identifier everywhere. |
| **Speaker ID** | `SPEAKER_01` and the like are unique only within one audio file. |
| **Backend key** | `<workflow>/<output-component>`, for example `faster-whisper/large-v3@silero_vad_v6@lang-cs`. The component is `{model}[{strategy}]@{vad}[@{align}]@lang-{language}`; the strategy exists only for NeMo (`[greedy]`, `[beam]`), and Gemini Transcribe has no VAD part. |

Workflow IDs are defined in `besedy/lib/backend_ids.py`. `canary-nemo-beam` writes
under the `canary-nemo` directory.

## Storage Layout

### Catalog files

`audio_catalog_<timestamp>.csv` is the catalog. `_loudness`, `_duplicates` and
`_joined` files stand next to it, and `audio_catalog.csv`,
`audio_catalog_loudness.csv` and so on are symlinks to the latest of each.

A moved source is not a duplicate. `catalog add` writes its new path to the
catalog, but lists it in the duplicates report while its old folder and Scan Root
are both missing or empty, until `catalog add --moved` confirms the move.
`catalog clean` keeps a recording whose source is gone while a file in that report
still holds its audio, or may be on an unmounted drive (its folder is missing).

The `*_loudness_normalized.csv` manifest records measurements made during fresh
conversion. Reused WAVs are not measured again and their quality fields stay
blank, because measurements of the original do not describe normalized audio.

### Transcripts, speakers and corrections

```text
transcripts/                                  # symlink to transcripts_<timestamp>/
  <workflow>/<output-component>/<audio_hash>/
    transcript.json
    transcript.{txt,srt,vtt}                  # optional, catalog export-transcripts
    response.json requests/ review.json previous/   # Gemini only, see gemini-finish.md
  speaker_diarization/<model>/<audio_hash>/speakers.json
  speaker_embeddings/pyannote-embedding/file/<audio_hash>/embeddings.json   # clustering cache
speaker_clusters_<timestamp>/                 # cross-recording speaker matches
corrections/                                  # see Corrected Transcripts
```

`<audio_hash>` in persisted artifact paths is the complete 64-character value.
Commands may accept or display an unambiguous prefix, but writers do not create
truncated hash directories.

The web app offers every backend key it finds for a recording. For speakers it
reads the first directory whose name starts with `pyannote_`.

### Hash Sidecars

Canonical sidecars use `<source>.audiohash`. Their first line is
formatted as `<hash><two spaces><filename>`, followed by the audio identity
contract and an exact source-file checksum used only for cache validation:

```text
0f2fa31aad030970207da2b59a89a49a0abb6172ea486528369ebf997291cc91  recording.mp3
# besedy-audio-hash-algorithm: pcm-s16le-16000hz-mono-sha256-v1
# besedy-source-file-sha256: 4ebc2f98437c9b4a49f1b7d036a4f49c08b8604e494af43373fda0627d791e66
```

Untyped `.audiohash` files are recomputed once because the identity contract
cannot be inferred from a 64-character value alone. The source-file checksum
is integrity metadata for deciding whether a typed sidecar still describes the
same source bytes; it is never a recording identifier or catalog join key.

## Transcript

[transcript.schema.json](schemas/transcript.schema.json) is the format and
`besedy/lib/validation/schema.py` checks it. What the schema does not say:

- `meta.backend` is the workflow ID, and `meta.audio_filepath` the source path at
  transcription time.
- `confidence` is not comparable between backends: NeMo averages about 0.93,
  Whisper about 0.88. Unknown confidence is `null`; Gemini has none.
- `meta.derivation` (Gemini only) lists the files and steps a transcript was made
  from; see [gemini-finish.md](gemini-finish.md#files-of-a-recording).

## Speakers

`speakers.json` holds `num_speakers` and `segments` of `speaker`, `start` and
`end`. Segments may overlap when people talk over each other. Join it to a
transcript by audio hash and overlapping time.

Embeddings are only a cache between diarization and clustering. `catalog
cluster-speakers` writes the matches across recordings, and a cluster member's
`(file_id, speaker)` is the diarization's `(audio_hash, speaker)`.

## Corrected Transcripts

Human correction ([ADR 0006](adr/0006-transcript-correction.md)) writes while
work is in progress, so its artifacts cannot live inside a transcript
generation, which [ADR 0002](adr/0002-artifact-generations.md) keeps immutable.
They sit under their own root, `[paths].corrections_dir` in `besedy.toml`,
defaulting to `<text_data_dir>/corrections`.

```text
corrections/
  corrections_<catalog_id>/
    index-sources/
      <audio_hash>.json            # effective search source for this recording
    <workspace_id>/
      source/
        transcript.json            # frozen machine source, byte-for-byte
      publications/
        <publication_id>/
          transcript.json          # published corrected transcript
          transcript.txt
          transcript.srt
          transcript.vtt
```

The web application's database decides which publication each consumer
resolves. **File existence alone never means a transcript is published.**

### Published transcript.json

A published corrected transcript is a valid canonical transcript. Correction changes text,
not timing, and the machine's `meta.backend` and `meta.model` stay, because they say
honestly where the timing came from. Summaries the machine derived from words that are no
longer there, such as word counts and timed words, are left out. `meta.correction` says
which publication it is; the detailed history stays in PostgreSQL.

### Index sources

The contract between the web application, which owns the correction database, and
the Python index build, which has none. The web application publishes the
effective search source of a recording here, and
`besedy/lib/rag_correction_sources.py` uses that file instead of the machine
transcript, in whatever backend scope is being indexed. The module documents the
fields. Three rules matter to anyone who touches these files:

- **A pointer that exists but cannot be honoured stops the index build.** Skipping
  it would put machine text back into search while the reader still serves the
  publication. The previous bundle stays in use until someone fixes or removes the
  pointer.
- **`activating` counts as much as `active`.** A publication writes its files
  before its database pointers move; a routine sync in between must already use
  the new text.
- `transcript_path` is relative to the corrections root, because the worker and
  the web container mount it in different places.

### Publication waits for the index

The database pointers of a publication do not move until the search index has confirmed
that it holds this publication's text; otherwise readers and search would show different
texts. Unpublishing and rollback wait for the index in the same way. If the index job
fails, the publication stays `ACTIVATING` with the error, and reconciling tries again.

A publication takes minutes, because every sync copies the whole active bundle, and it
queues behind a running ingest.
