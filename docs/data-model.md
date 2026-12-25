# Data Model

> **Last Updated:** 2026-07-15

On-disk data contracts for transcripts, diarization, embeddings, and speaker
clusters. Covers identifiers, storage layout, JSON schemas, directory discovery
rules, and metrics.

Does **not** cover: web database model, CSV sync, or CatalogEntry joins (see
web-specific docs for those).

---

## Table of Contents

1. [Identifiers and Terminology](#identifiers-and-terminology)
2. [Backend Identifiers](#backend-identifiers)
3. [Storage Layout](#storage-layout)
4. [Transcript Schema (transcript.json)](#transcript-schema)
5. [Diarization Schema (speakers.json)](#diarization-schema)
6. [Speaker Embeddings](#speaker-embeddings)
7. [Speaker Clusters](#speaker-clusters)
8. [Corrected Transcripts](#corrected-transcripts)
9. [Directory Structure and Discovery](#directory-structure-and-discovery)
10. [Relationships and Join Keys](#relationships-and-join-keys)
11. [Metrics Reference](#metrics-reference)

---

## Identifiers and Terminology

| Term | Definition |
|------|------------|
| **Audio hash** | SHA-256 of decoded signed 16-bit PCM audio (`pcm-s16le-16000hz-mono-sha256-v1`, 64 hex chars). Ignores container metadata (ID3 tags, cover art) so identical decoded audio content yields the same hash across files. Primary recording identifier everywhere. |
| **Speaker ID scope** | Speaker identifiers (e.g. `SPEAKER_01`) are unique only within a single audio file. The same ID in different files refers to different speakers. |
| **Segment** | Continuous speech region with text, timestamps, and confidence. |
| **Word** | Individual word with precise timing and confidence score. |
| **Pipeline naming** | Format: `model[strategy]@vad[@align]@lang-<language>`. Model = ASR engine. Optional strategy = NeMo decode mode (`[greedy]`/`[beam]`). VAD = voice activity detector. Align = alignment model when applicable. Czech uses `@lang-cs`; automatic detection uses `@lang-auto`. |

---

## Backend Identifiers

Canonical workflow IDs used in CLI commands, directory names, and
`meta.backend` inside transcript JSON.

| Backend | Workflow ID | Directory Pattern |
|---------|-------------|-------------------|
| Canary-NeMo | `canary-nemo` | `canary-nemo/nvidia_canary-1b-v2[greedy]@frame_vad_multilingual_marblenet_v2_0@lang-cs` |
| Canary-NeMo (beam) | `canary-nemo-beam` | `canary-nemo/nvidia_canary-1b-v2[beam]@...@lang-cs` |
| Faster-Whisper | `faster-whisper` | `faster-whisper/large-v3@silero_vad_v6@lang-cs` |
| WhisperX | `whisperx` | `whisperx/large-v3@silero@lang-cs` |
| Qwen3-ASR | `qwen3-asr` | `qwen3-asr/<model>@<vad>[@<align>]@lang-cs` |
| Gemini Transcribe | `gemini-transcribe` | `gemini-transcribe/gemini-transcribe-1@lang-cs` |
| Pyannote Diarization | `pyannote` | `speaker_diarization/pyannote_speaker-diarization-community-1` |

**Output-component pattern:**
`{model_name}[{strategy}]@{vad_model}[@{align_model}]@lang-{language}`.
The language suffix separates transcripts produced with different language
settings. Czech (`language = "cs"`, also the default when omitted) uses
`@lang-cs`; older unsuffixed Czech directories must be migrated.

Source of truth: `besedy/lib/backend_ids.py`

---

## Storage Layout

### Catalog Files

| Path | Contents |
|------|----------|
| `audio_catalog_<timestamp>.csv` | Audio hash, `Hash Algorithm`, ffprobe metadata, `added_at` (ISO 8601). Created by `catalog create`. |
| `audio_catalog_<timestamp>_loudness.csv` | Loudness/volume analysis. Created by `catalog loudness`. Required for `stage-audio`. |
| `audio_catalog_<timestamp>_duplicates.csv` | Duplicate-file report (same audio hash). Created by `catalog create` or `catalog add` when duplicates found. A moved source is not a duplicate: `catalog add` writes its new path to the catalog, but lists it here while its old folder and Scan Root are both missing or empty, until `catalog add --moved` confirms the move. `catalog clean` keeps a recording whose source is gone while a file listed here still holds its audio, or may be on an unmounted drive (its folder is missing). |
| `audio_catalog_<timestamp>_joined.csv` | Joined-audio manifest (source parts + output hash/path). Created by `catalog join`. |
| `audio_catalog.csv` | Symlink to latest basic catalog. Auto-updated by `catalog create`. |
| `audio_catalog_loudness.csv` | Symlink to latest loudness catalog. Auto-updated by `catalog loudness`. |
| `audio_catalog_duplicates.csv` | Symlink to latest duplicates report. |
| `audio_catalog_joined.csv` | Symlink to latest joined manifest. |
| `sample.csv` | Subset manifest for quick testing. |

### Transcript and Diarization Files

| Path | Contents |
|------|----------|
| `transcripts/<backend>/<output-component>/<audio_hash>/transcript.json` | Canonical transcript (all backends share the same schema). |
| `transcripts/gemini-transcribe/<output-component>/<audio_hash>/{response.json,requests/,review.json,previous/}` | What a Gemini transcript is made from: the service's answers, kept unchanged, and the applied review. See [gemini-finish.md](gemini-finish.md#files-of-a-recording). |
| `transcripts/<backend>/<output-component>/<audio_hash>/transcript.{txt,srt,vtt}` | Sidecar files: plain text, SRT subtitles, WebVTT subtitles. Generated by `just catalog export-transcripts`. |
| `transcripts/speaker_diarization/<model>/<audio_hash>/speakers.json` | Pyannote diarization segments. |
| `transcripts/speaker_embeddings/pyannote-embedding/file/<audio_hash>/embeddings.json` | Per-speaker embedding vectors (internal clustering cache). |
| `speaker_clusters_<timestamp>/clusters_pyannote.json` | Cross-file speaker cluster assignments. Symlinked from `speaker_clusters/`. |
| `corrections/corrections_<catalog_id>/…` | Human correction workspaces and published corrected transcripts. See [Corrected Transcripts](#corrected-transcripts). |

`<audio_hash>` in persisted artifact paths is the complete 64-character value.
Commands may accept or display an unambiguous prefix, but writers do not create
truncated hash directories.

### Staging and Logs

| Path | Contents |
|------|----------|
| `<staging-dir>/{hash}.wav` | Normalized WAV files for transcription. Created by `just catalog stage-audio`. |
| `logs/ffmpeg/ffmpeg_stage_*.log` | Source-audio prep logs (resampling, trimming). |

The `*_loudness_normalized.csv` manifest records measurements made during fresh
conversion. Reused WAVs are not reanalyzed; their quality fields stay blank,
because original-source measurements do not describe normalized audio. WAV
overwrites publish validated replacements atomically, including replacement of
a staged symlink itself without changing its target.

### Processing Pipeline

`catalog run-pipeline` orchestrates source audio in the catalog CSV -->
loudness analysis --> 16 kHz mono staging --> transcription and downstream
artifacts. The `catalog loudness` and `catalog stage-audio` names above are the
lower-level handlers responsible for those intermediate files.

---

## Transcript Schema

**File:** `transcript.json`
**Location:** `transcripts/<backend>/<output-component>/<audio_hash>/transcript.json`
**JSON Schema:** `docs/schemas/transcript.schema.json`
**Validator:** `besedy/lib/validation/schema.py`

All transcription backends write the same canonical format. The `meta` block
carries backend-specific provenance; the `segments` array is structurally
identical across backends.

### Top-Level Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `meta` | object | No | Backend/model provenance, generation parameters, summary stats. |
| `language` | string | No | ISO 639-1 language code (e.g. `"cs"`). May appear at top level or inside `meta`. |
| `duration` | number | No | Total audio duration in seconds. May appear at top level or inside `meta`. |
| `segments` | array | **Yes** | Array of transcript segments. |

### meta Object

| Field | Type | Description |
|-------|------|-------------|
| `backend` | string | Workflow ID matching directory name (`canary-nemo`, `faster-whisper`, `whisperx`, `qwen3-asr`, `gemini-transcribe`). |
| `model` | string | Model identifier (e.g. `nvidia/canary-1b-v2`, `large-v3`). |
| `audio_filepath` | string | Path to source audio at transcription time. |
| `duration` | number | Total audio duration in seconds. |
| `num_segments` | number | Segment count. |
| `num_words` | number | Total word count. |
| `transcript_text` | string | Full concatenated transcript text. |
| `generation_params` | object | Backend-specific parameters (VAD config, compute settings, decoding options). |
| `derivation` | object | Gemini Transcribe only: `{"version": 1, "steps": [...]}`, the files and steps the transcript was made from, each file with its SHA-256. See [gemini-finish.md](gemini-finish.md#files-of-a-recording). |

### Segment Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | number | No | Segment index (0-based). |
| `text` | string | **Yes** | Transcribed text for this segment. |
| `start` | number | **Yes** | Start time in seconds (float). |
| `end` | number | **Yes** | End time in seconds (float). |
| `confidence` | number | No | Average confidence (0.0--1.0). Calibration differs by backend. |
| `words` | array | No | Word-level timestamps (when available). |
| `speaker` | string | No | Speaker ID (when diarization has been merged). |

### Word Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `word` | string | **Yes** | Individual word (may include punctuation). |
| `start` | number | **Yes** | Word start time in seconds. |
| `end` | number | **Yes** | Word end time in seconds. |
| `confidence` | number | No | Word confidence (0.0--1.0). |

### Example (minimal)

```json
{
  "language": "cs",
  "duration": 3245.67,
  "segments": [
    {
      "id": 0,
      "text": "Dobry den, vitejte.",
      "start": 0.0,
      "end": 2.5,
      "words": [
        { "word": "Dobry", "start": 0.0, "end": 0.8, "confidence": 0.95 },
        { "word": "den,", "start": 0.9, "end": 1.3, "confidence": 0.92 },
        { "word": "vitejte.", "start": 1.5, "end": 2.5, "confidence": 0.88 }
      ]
    },
    {
      "id": 1,
      "text": "Dnes budeme mluvit o...",
      "start": 3.0,
      "end": 5.2
    }
  ]
}
```

### Backend-Specific Notes

**Canary-NeMo:** Uses Frame VAD (MarbleNet) for segmentation. `generation_params`
includes VAD tuning (chunk length, silence thresholds, padding). Confidence
calibration ~0.93 average.

**Faster-Whisper:** Silero VAD, CUDA float16 inference. `generation_params`
includes `duration_after_vad`, full `transcription_options` (beam size, repetition
penalty, temperature schedule). Confidence calibration ~0.88 average.

**WhisperX:** Silero VAD + alignment model (`comodoro/wav2vec2-xls-r-300m-cs-250`)
for stable word timings. Produces raw output first (`_raw_whisperx` when
`--keep-raw` is enabled), then auto-converts to canonical format.

**Gemini Transcribe:** A remote service that returns timed words only. Its
answer is stored unchanged as `response.json` next to the transcript, and the
transcript is derived from it (`meta.derivation`); later fills and the applied
review are kept the same way. No confidence values (`null`).

> **Legacy note:** whisper.cpp is no longer a backend, and its raw-dump
> converter has been removed. Transcript JSON is read as strict UTF-8.

---

## Diarization Schema

**File:** `speakers.json`
**Location:** `transcripts/speaker_diarization/pyannote_speaker-diarization-community-1/<audio_hash>/speakers.json`

Pyannote is the sole active diarization backend.

### Top-Level Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `audio_file` | string | No | Path to source audio at diarization time. |
| `model` | string | No | Diarization model identifier. |
| `num_speakers` | number | **Yes** | Total number of detected speakers. |
| `segments` | array | **Yes** | Array of speaker segments. |

### Segment Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `speaker` | string | **Yes** | Speaker identifier (e.g. `SPEAKER_00`). |
| `start` | number | **Yes** | Segment start time in seconds. |
| `end` | number | **Yes** | Segment end time in seconds. |

### Example

```json
{
  "num_speakers": 2,
  "segments": [
    { "speaker": "SPEAKER_00", "start": 0.0, "end": 15.3 },
    { "speaker": "SPEAKER_01", "start": 15.5, "end": 28.7 },
    { "speaker": "SPEAKER_00", "start": 29.0, "end": 45.2 }
  ]
}
```

### Notes

- Speaker IDs are scoped to a single audio file (not globally unique).
- Segments may overlap when speakers talk over each other.
- The `SPEAKER_XX` format is conventional but not enforced.
- Fine-grained segmentation (~3.3 s average per segment).
- Typically 4--10 speakers per recording.

---

## Speaker Embeddings

**File:** `embeddings.json`
**Location:** `transcripts/speaker_embeddings/pyannote-embedding/file/<audio_hash>/embeddings.json`

Internal intermediate artifact for speaker clustering. Not intended for direct
analysis, similarity queries, or speaker verification.

**Pipeline:** Diarization --> Embeddings (cached) --> Clustering

### Schema

| Field | Type | Description |
|-------|------|-------------|
| `metadata.version` | number | Schema version. |
| `metadata.mode` | string | Processing mode (e.g. `"file"`). |
| `metadata.model_name` | string | Embedding model identifier. |
| `metadata.min_duration` | number | Minimum segment duration in seconds. |
| `metadata.audio_file` | string | Source audio path. |
| `metadata.segments_checksum` | string | SHA-1 checksum of input segments. |
| `metadata.updated_at` | string | ISO 8601 timestamp. |
| `speakers.<ID>.vector` | array | 512-dimensional embedding vector (floats). |
| `speakers.<ID>.duration` | number | Total speaking time in seconds. |
| `speakers.<ID>.num_segments` | number | Number of segments for this speaker. |

---

## Speaker Clusters

**File:** `clusters_pyannote.json`
**Location:** `speaker_clusters_<timestamp>/clusters_pyannote.json`
(symlink: `speaker_clusters/clusters_pyannote.json`)

Groups similar speakers across different recordings using cosine similarity on
Pyannote embeddings.

### Available Variants

| File | Distance Threshold |
|------|--------------------|
| `clusters_pyannote-embedding.json` | 0.35 (default) |
| `clusters_pyannote-embedding_d035.json` | 0.35 |
| `clusters_pyannote-embedding_d040.json` | 0.40 |
| `clusters_pyannote-embedding_d045.json` | 0.45 |
| `clusters_pyannote-embedding_d050.json` | 0.50 |

### Schema

**metadata:**

| Field | Type | Description |
|-------|------|-------------|
| `cluster_distance` | number | Clustering distance threshold. |
| `num_files` | number | Number of audio hashes processed. |
| `num_speakers` | number | Total (file_id, speaker) entries. |
| `num_clusters` | number | Multi-file + singleton clusters. |
| `num_multi_file_clusters` | number | Clusters spanning multiple files. |
| `num_singleton_clusters` | number | Single-member clusters. |
| `timestamp` | string | ISO 8601. |

**speakers array:** One entry per (file_id, speaker) pair.

| Field | Type | Description |
|-------|------|-------------|
| `index` | number | Global speaker index. |
| `file_id` | string | Audio hash. |
| `speaker` | string | Speaker ID within that file. |

**clusters array:**

| Field | Type | Description |
|-------|------|-------------|
| `cluster_id` | number | Cluster identifier. |
| `size` | number | Number of members. |
| `num_files` | number | Number of distinct audio files in cluster. |
| `members` | array | Array of `{index, file_id, speaker}` objects. |
| `distances` | object | `{min, avg, max}` pairwise distances within cluster. |

**Optional large arrays:** `distance_matrix` (pairwise distances) and
`all_pairs` (detailed pair records with `cosine_distance` and
`similarity_percent`). Both can be very large.

---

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

A published corrected transcript is a valid canonical transcript. It keeps the
source facts — the honest `meta.backend` and `meta.model` of the machine
transcript underneath, the recording duration, the generation parameters — and
recomputes or drops every summary the machine derived from words it no longer
contains. `meta.num_words` is omitted, because v1 carries no timed word arrays
and counting words is language-dependent.

Each segment carries the fixed source `start` and `end`, the approved `text`,
`confidence: null` and `words: []`. Correction changes text, not timing.

It adds one provenance block; detailed audit history stays in PostgreSQL.

```json
{
  "meta": {
    "correction": {
      "schema_version": 1,
      "workspace_id": "…",
      "publication_id": "…",
      "source_fingerprint": "…",
      "published_at": "…",
      "required_approvals": 2
    }
  }
}
```

### index-sources/&lt;audio_hash&gt;.json

The contract between the web application, which owns the correction database,
and the Python index build, which has none. The web application publishes the
effective search source for a recording here; `besedy/lib/rag_correction_sources.py`
reads it and substitutes that file for the machine transcript of the same audio
hash in whatever backend scope is being indexed.

| Field | Meaning |
|-------|---------|
| `schema_version` | `2`. A pointer with an unknown version is ignored, not guessed at. |
| `workflow_group_id` | Catalog. A pointer naming another catalog is ignored. |
| `audio_hash` | The recording whose transcript this is. |
| `workspace_id`, `publication_id` | Provenance for operators reading the tree. |
| `state` | `activating` or `active`; any other value is ignored. |
| `backend` | The machine backend the corrections descend from. Provenance only. |
| `transcript_path` | Path to the published `transcript.json`, relative to the corrections root, so a differently mounted reader still resolves it. |
| `artifact_sha256` | SHA-256 of that file's bytes. The indexer hashes the file and ignores a pointer that does not match, so this is an integrity check at the boundary that consumes the artifact rather than metadata agreeing with metadata. Deliberately not the indexer's own source fingerprint, which is derived from segment timing and text: the two are different identities with different owners. |

`activating` is honoured as readily as `active`. During the window where a
publication has written its artifacts but has not yet committed its database
pointers, a routine sync must already resolve the new text — otherwise it would
classify the hash as changed and revert the corrected chunks to machine text.

### Publication waits for the index

The pointer is written in `activating` state, and the database pointers do not
move until the search side has confirmed what it holds. The web application
submits a `sync_correction_index_flow` job through the jobs API, carrying
its search backend key; the host ingest worker runs
`catalog rag-colbert-index --group <catalog> --backend <key> --transcripts-root
<parent>/transcripts_<catalog> --hash <audio_hash>`, pinned to the catalog's
own transcript generation rather than the host's `transcripts` symlink, reads
the recording's row from the new bundle's `source_state.sqlite`, and reports it to
`POST /api/internal/correction/index-sync/complete`. The web application
accepts the report only if the reported `transcript_path` ends with this
publication's `corrections_<catalog_id>/<workspace_id>/publications/<publication_id>/transcript.json`
— paths are compared by their tail under the corrections root because the
worker and the web container mount the tree at different places — and only
then moves both database pointers and flips the pointer to `active`. A report
naming a different source, or a failed sync, leaves the publication
`ACTIVATING` with the error recorded; reconciling submits the job again.

Withdrawal from search and rollback run the same job with `operation` set to
`withdraw` or `rollback`. Their intents (`search_withdrawal_id`,
`ROLLING_BACK`) clear only when the report shows the machine text, or the
previous publication, is what the bundle holds again.

---

## Directory Structure and Discovery

### Full Tree

```
transcripts/
  canary-nemo/
    nvidia_canary-1b-v2[greedy]@frame_vad_multilingual_marblenet_v2_0@lang-cs/
      {audio_hash}/
        transcript.json
  faster-whisper/
    large-v3@silero_vad_v6@lang-cs/
      {audio_hash}/
        transcript.json
        transcript.txt          # optional sidecar
        transcript.srt          # optional sidecar
        transcript.vtt          # optional sidecar
  whisperx/
    large-v3@silero@comodoro_wav2vec2-xls-r-300m-cs-250@lang-cs/
      {audio_hash}/
        transcript.json
  speaker_diarization/
    pyannote_speaker-diarization-community-1/
      {audio_hash}/
        speakers.json
  speaker_embeddings/
    pyannote-embedding/
      file/
        {audio_hash}/
          embeddings.json

speaker_clusters_<timestamp>/
  clusters_pyannote.json
  clusters_pyannote-embedding.json
  clusters_pyannote-embedding_d035.json
  clusters_pyannote-embedding_d040.json
  clusters_pyannote-embedding_d045.json
  clusters_pyannote-embedding_d050.json
```

### Audio Hash Format

64 hexadecimal characters (SHA-256).
Example: `0f2fa31aad030970207da2b59a89a49a0abb6172ea486528369ebf997291cc91`

The catalog's `Hash Algorithm` value is
`pcm-s16le-16000hz-mono-sha256-v1`. A file that ffmpeg cannot decode is
reported as an ingest error and omitted from the catalog; Besedy never
substitutes a different identity algorithm for the canonical `Hash` column.

Catalogs without `Hash Algorithm` are unsupported and cannot be appended to or
merged. Recreate them from source audio so every identity is computed under the
canonical contract.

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

### Discovery Rules

1. The web app uses the **first** model directory found under each backend.
2. Diarization backends are matched by **prefix** (`pyannote_*`).
3. If no model directory exists under a backend, that backend is unavailable.
4. Audio hash directories are immediate children of the model directory.

### Sidecar Files

| Format | Extension | Description |
|--------|-----------|-------------|
| Plain text | `.txt` | Raw transcript text, one segment per line. |
| SRT | `.srt` | SubRip subtitle format with timestamps. |
| VTT | `.vtt` | WebVTT subtitle format with timestamps. |

Generated by `just catalog export-transcripts`.

---

## Relationships and Join Keys

```
Audio File (SHA-256 hash)
  |
  +-- Transcript (per backend: canary-nemo, faster-whisper, whisperx, qwen3-asr, gemini-transcribe)
  |
  +-- Speaker Diarization (Pyannote only)
        +-- Speaker Embeddings (internal clustering cache)
              +-- Speaker Clusters (multiple distance thresholds)
```

**Transcripts <--> Diarization:** Join on audio hash + time overlap.

```
transcript_segment.audio_hash == diarization.audio_hash
AND transcript_word.start >= diarization_segment.start
AND transcript_word.end   <= diarization_segment.end
```

**Diarization <--> Clusters:** Join on `(file_id, speaker)` in cluster members
matching `(audio_hash, speaker)` in diarization segments.

**Embeddings** are an intermediate cache between diarization and clustering.
For analysis, use diarization data directly for speaker timing and cluster data
for cross-recording speaker identification.

---

## Metrics Reference

| Term | Definition | Typical Values |
|------|------------|----------------|
| **Confidence** | ASR model certainty about a word/segment (0--1). Calibration varies by model. | NeMo ~0.93, Whisper ~0.88 |
| **Z-Score** | Normalized confidence (standard deviations from model mean). Enables fair cross-model comparison. | 0 = mean, +/-2 = unusual |
| **Jaccard Similarity** | Set-based similarity: \|intersection\| / \|union\| of word sets. Used for short section comparison. | 0.0 = no overlap, 1.0 = identical |

---

## Code References

| Purpose | Path |
|---------|------|
| Backend ID definitions | `besedy/lib/backend_ids.py` |
| Transcript path iteration | `besedy/core/paths.py` |
| Transcript file lookup | `besedy/lib/data/lookup.py` |
| JSON loading (strict UTF-8) | `besedy/lib/data/encoding.py` |
| Transcript schema validation | `besedy/lib/validation/schema.py` |
| Machine-readable JSON schema | `docs/schemas/transcript.schema.json` |
| CLI analysis dispatcher | `besedy/cli/analyze.py` |
| CLI validation command | `besedy/cli/catalog.py validate` |
