# ML Backends

> **Last Updated:** 2026-12-11

How Besedy's ML backends are deployed and configured.

---

## Runtime Model

All ML backends run through Docker. Host-managed virtual environments under
`external/*-env/.venv/` are not part of the supported runtime model.

Layout:

- The main `.venv/` runs Besedy itself and lightweight shared dependencies.
- `just setup` keeps that host environment lean by default.
- Use `just setup-ml` when you need optional host-side workflow, speaker, or
  RAG helper modules.
- Use `just setup-jobs` when you need host-side Prefect jobs tooling.
- Transcription and diarization workers run through Docker.
- Host cache paths stay persistent even though worker containers are ephemeral.

Containers are launched by the CLI with per-invocation bind mounts,
`BESEDY_CONFIG` propagation, persistent cache mounts, and the calling UID/GID.

Dependency versions live in build files (`pyproject.toml`, `uv.lock`,
`backends/*/Dockerfile` and `requirements.lock`,
`rag-services/colbert/Dockerfile` and `requirements.lock`,
`rag-services/docker-compose.yml`, `web/package.json`).

### Locked Worker Images

The faster-whisper, NeMo, WhisperX, pyannote, gemini-transcribe and ColBERT
images are locked so that a rebuild reproduces the image that produced the
existing transcripts and indexes (for gemini-transcribe, the image that holds
the API key; its transcripts come from the remote service). Each Dockerfile pins its base image by digest and installs its
`requirements.lock` (the image's `pip freeze --all`) with
`pip install --no-deps`, so pip installs exactly the locked versions.
Debian/Ubuntu packages from `apt-get` (for example ffmpeg) and the build tools
pip fetches for the few source-only packages are not locked. qwen3-asr is
experimental and not locked.

Upgrading an engine is a deliberate change: update the base image digest in
`FROM` if needed, install the new versions in a scratch container, regenerate
the lock from it with `pip freeze --all`, and compare transcripts from the old
and new images on a few fixed recordings before replacing the `:local` image.
Keep the lock's comment header and its `--extra-index-url` line: `pip freeze`
writes neither, and without the index the `+cu128` torch pins cannot install.
The header lists the image's top-level requirements to install.

---

## Model Serving Stack

The model-serving stack is independent of the web app stack and shared by dev,
test, and prod web environments on the same host.

### Service Table

| Container | Purpose | Endpoint | Profile |
|-----------|---------|----------|---------|
| `besedy-colbert` | Warm ColBERT query server (active retrieval path) | `http://127.0.0.1:8192` | default |

Requirements: NVIDIA GPU with CUDA, Docker with NVIDIA Container Toolkit
(`nvidia-ctk`), BuildKit/Buildx.

### ColBERT Sidecar Architecture

The `besedy-colbert` container keeps a persistent Python query server. Query
traffic goes to the warm in-container server, so repeated lookups against the
same sidecar index avoid reloading the model. One-off build and token-audit
jobs still use the worker script.

**Cold-load penalty.** The first query against a new sidecar index pays a
cold-load penalty while the server loads that index. Subsequent queries against
the same index stay warm until the container restarts or a different index is
requested.

**Preloading.** Set `COLBERT_PRELOAD_INDEX_DIR` to a sidecar index path inside
the container. If the path exists, the container loads it before marking the
service healthy. If it does not exist, the server logs a warning and continues
without a preloaded index; if it is empty, the server logs that no preload is
configured. The value lives in `~/.config/lukleh/besedy/rag-services.env` (or
the file `BESEDY_RAG_SERVICES_ENV` names; template `rag-services/.env.example`),
which every `just colbert-up` / `rag-services-up` passes to Compose through
`scripts/run_rag_services_compose.sh`, so recreating the container keeps it.
Use the wrapper (or the recipes) instead of raw `docker compose`; the file sets
the preload only, and the host path overrides stay shell variables because the
Python ColBERT runtime also calls Compose directly.
Point it at the `index` symlink
(`/data/state/rag_colbert/<wg_id>/<backend_slug>/<chunk_ver>/<model_slug>/index/colbert_index`),
not at an `index_<timestamp>/` folder: every index update, including the
incremental syncs, writes a new timestamped folder and moves the symlink, and
the server keys the loaded index by the resolved path, so a pinned timestamp
warms an old build and cold-loads the active one on the first search.

**GPU indexing.** The `colbert-indexer` profile provides an ephemeral GPU build
worker, separate from the long-lived CPU query server. Both share Hugging Face
and Torch cache volumes. The indexer fixes bundle ownership back to the host
user after each run.

```
colbert          long-lived CPU query server (default profile)
colbert-indexer  ephemeral GPU build worker  (colbert-indexer profile)
```

The `rag-colbert-index` command defaults to the GPU Docker `colbert-indexer`
runtime on GPU hosts and to the CPU `docker` runtime on CPU-only hosts. The
live Docker query service always stays on CPU. Use `--runtime docker` to force
the CPU Docker path for a direct index build.

`index_bsize=32` is the benchmark-backed default. Lowering to 16 or 8 reduced
recall and did not lower observed peak VRAM on the reference machine.

**Health check:**

```bash
curl -fsS http://127.0.0.1:8192/health
```

**Bundle resolution.** The web route asks the ColBERT sidecar to resolve the
active validated bundle from `RAG_COLBERT_ROOT_DIR`. Required artifacts per
bundle:

- `colbert_index/`
- `index_meta.json`
- `chunk_store.sqlite`

The development and production web apps reach ColBERT over the shared
`besedy-internal` network via `RAG_COLBERT_URL=http://besedy-colbert:8192/query`.
The host port binds `127.0.0.1` only; containers cannot reach host ports
([egress-isolation.md](web/egress-isolation.md)).

### Web Environment Integration

Development and production use the same shared ColBERT container. The test stack
runs its own stand-in, `rag-mock`, with a few fixed answers
(`web/tests/e2e/rag-mock/server.mjs`), and must never query the shared one.
The web container does not need filesystem access to bundles; the RAG services
stack resolves and serves them. Key env vars:

- `RAG_COLBERT_URL=http://besedy-colbert:8192/query`
- `RAG_COLBERT_ROOT_DIR=/data/state/rag_colbert` (the bundle root as the
  ColBERT container mounts it; the default when unset)
- `RAG_COLBERT_TIMEOUT_MS=8000` (timeout for each request to the sidecar)

### Retrieval Flow

```
Indexing                              Query
--------                              -----
Documents -> chunk -> ColBERT build   Query -> ColBERT sidecar /query
         -> bundle on disk                   -> bundle lookup / neighbors
                                             -> PostgreSQL ACL + metadata filter
                                             -> top snippets
```

---

## Config Tuning

The full config key reference lives in `besedy.toml.example` and the
`besedy/config/settings.py` dataclass. This section covers the tuning-sensitive
parameters.

### Gemini Transcribe (Remote Service)

`gemini-transcribe` is the one backend that runs no model on this host. Its
worker container uploads each staged recording to Google's Gemini API, waits
for the transcript and deletes the upload. See
[ADR 0015](adr/0015-remote-transcription-service.md) for the decision.

- **Audio leaves the host.** Enable it only for recordings that may be sent to
  Google. Google's paid tier does not use the audio to improve its products;
  the free tier does.
- **Off by default.** No example entry enables it. Keep
  `pipeline_default = false`: ingest fails when a default workflow produces no
  transcript, so an API outage or an empty balance would block every upload.
- **Failures.** A recording the service cannot finish is logged and skipped;
  the others are still transcribed and the command exits 2. It has no
  transcript, so every later run sends it again until it is finished with
  [`gemini-finish pieces`](gemini-finish.md#1-gaps) or removed. A key, quota,
  balance or network error stops the run, also when the service reports it only
  after it accepted the recording.
- **Key.** Export `GEMINI_API_KEY` in the shell that runs the pipeline. Without
  it the workflow reports the backend as unavailable.
- **Config.** An entry takes `model` (`gemini-transcribe-1`), `language` and
  an optional `vocabulary_file`; `vad_model`, `align_model` and `strategy` are
  rejected.
- **Vocabulary.** `vocabulary_file` names a UTF-8 text file of names and terms
  the service should favour: one per line, written as it should appear, at
  most 1,000; blank lines and lines starting with `#` are ignored. A relative
  path is relative to `besedy.toml`. Only that file is mounted into the worker
  container, not its folder. The list is a hint, not a dictionary. Each
  transcript records the number of terms and a SHA-256 of the list in
  `meta.generation_params`. Changing the list does not change the output
  folder, so existing transcripts are redone only with `--overwrite`.
- **Output.** The service returns words with timings and no scores, so
  `confidence` is `null` throughout. Besedy builds the segments: one ends after
  sentence punctuation, before a pause of more than a second, or at 30 seconds.
- **A transcript-check source only with VAD regions.** The check cuts spans
  from `vad_segments` ([ADR 0016](adr/0016-correction-source-without-decoded-chunks.md)).
  The worker does not write them; `catalog gemini-finish apply` cuts them from
  the transcript's own words as part of finishing it.
- **What it keeps.** The worker stores the service's answer unchanged as
  `response.json` and builds `transcript.json` from it; `meta.derivation`
  names the answer and its SHA-256. A rerun moves the earlier answer and
  transcript to `previous/`; no answer is overwritten or deleted.
- **Finishing.** Filling the stretches it left out and applying a reviewed
  correction is a manual step that keeps its files the same way:
  [gemini-finish.md](gemini-finish.md).
- **Not reproducible.** The model is served by Google and can change behind
  the same name; a rerun with `--overwrite` may differ.
- **Cost.** Billed per token by Google; a 3.5 hour recording cost about
  0.73 USD in December 2026.

Build the image once: `docker compose -f backends/docker-compose.yml build gemini-transcribe`.

### Transcription Language

Each `[[transcription_workflows]]` entry has its own `language`, an ISO 639
code. Use `"auto"` for faster-whisper, WhisperX, Qwen3-ASR, and Gemini
Transcribe to request backend language detection. Canary requires a concrete prompt language such as
`"cs"`. Qwen3-ASR expects full language names ("Czech"); the workflow derives
them from the configured code at the inference boundary. Gemini Transcribe
expects a regional code ("cs-CZ"), derived the same way.

Entries that omit `language` default to `"cs"` — the inference behavior every
workflow had before language became configurable. Automatic detection is always
an explicit opt-in.

For WhisperX with `language = "auto"`, omit `align_model`; WhisperX then chooses
an alignment model after detecting the language. A fixed language-specific
alignment model should only be paired with a matching explicit language;
requesting `auto` with a fixed aligner is rejected, at config load and at the
workflow CLI.

The configured language is also part of transcript identity: `auto` appends
`@lang-auto` to the workflow output component, and every concrete language
appends `@lang-<code>`. Czech (`cs`, explicit or defaulted) uses `@lang-cs`.
Unsuffixed Czech transcript trees from before September 2026 are no longer
written; to rename one, follow
[Renaming a transcript backend key](migrations/renaming-a-transcript-backend-key.md).
Canary translation runs with different source and target languages append
`@lang-<source>-<target>` so translations never collide with native
transcriptions.

### VAD (`[vad]`)

`min_silence_ms` controls segment splitting. Omit to use backend defaults.

| Use case | Range | Effect |
|----------|-------|--------|
| Rapid speech | 200--300 ms | More, shorter segments |
| Sparse dialogue | 800--1000 ms | Fewer, longer segments |

### Diarization speaker limits

`catalog diarize --pyannote-min-speakers` and `--pyannote-max-speakers` set
optional speaker-count bounds. Without these flags, pyannote estimates the
speaker count. The pipeline also leaves these bounds unset.

The retired `[diarization]` and `[analysis]` TOML sections are rejected; see
[Retired configuration cutover](web/operations.md#retired-configuration-cutover)
for the upgrade.

### ColBERT Indexing

`index_bsize=32` is the benchmark-backed default. Do not lower without
per-host benchmarks showing a benefit.

### Audio

`sample_rate` must be 16000. All transcription backends require 16 kHz mono
WAV input. Changing this requires re-staging all audio.

---

## Verification

E2E verification proves the Docker runtime works on a real recording with real
artifacts, real caches, and host-resolvable paths.

### Principles

- Use the main CLI, not backend worker scripts directly.
- Use a scratch config (`cp besedy.toml /tmp/besedy-docker-e2e.toml`) and
  scratch output roots.
- Use a directory containing exactly one real speech recording.
- Run every backend twice: once cold, once warm. The warm run proves cache
  reuse.

### Backend Matrix

Transcription: `faster-whisper`, `whisperx`, `qwen3-asr`, `nemo` (greedy +
beam). Diarization: `pyannote`. `gemini-transcribe` loads no model, so the
cold and warm runs do not apply to it; one run with a valid key is enough.

### Artifact Checks

**Transcription:**

- `transcript.json` exists under the configured transcripts root.
- `meta.backend` matches the backend that ran.
- `meta.audio_filepath` is a real host path, not a container-only `/workspace/...`.
- File owner is the calling user, not `root`.

**Diarization:**

- `speakers.json` exists.
- `audio_file` is a real host path.
- File owner is the calling user.

### Minimum Pass Criteria

A backend is verified only if all of the following are true:

1. The real CLI command succeeds.
2. The expected output artifact exists.
3. Persisted metadata contains host-resolvable paths.
4. Outputs are not root-owned.
5. The warm rerun succeeds.
6. The warm rerun reuses caches (no fresh downloads).

### Cache Expectations

All model and runtime caches must persist across runs (HF, Torch, non-HF
artifacts). If a backend redownloads on the warm rerun, treat it as a Docker
runtime bug.

---

## Production Rollout

### ColBERT Rollout Sequence

Three steps, in this order:

1. **Build the bundle.** Ensure a complete ColBERT bundle exists for the
   production catalog/backend (index, metadata, chunk store).
2. **Preload and restart.** Make sure `COLBERT_PRELOAD_INDEX_DIR` in the
   rag-services env file points at the production `index/colbert_index`
   symlink. Recreate the ColBERT container so the preferred index is warm
   before the service marks itself healthy.
3. **Deploy web.** Rebuild and restart the production web container.

```bash
# 1) Check the preload (the container path of the `index` symlink)
grep COLBERT_PRELOAD_INDEX_DIR ~/.config/lukleh/besedy/rag-services.env

# 2) Recreate ColBERT
bash scripts/run_rag_services_compose.sh up -d --build --force-recreate colbert

# 3) Rebuild web
just prod-rebuild
```

### Rollout Verification

```bash
curl -s http://localhost:3000/api/version | jq          # web revision
curl -fsS http://127.0.0.1:8192/health | jq             # ColBERT healthy
curl -fsS http://127.0.0.1:8192/resolve \
  -H 'Content-Type: application/json' \
  -d '{"workflow_group_id":"<wg_id>","backend_key":"<bk>","colbert_model":"jinaai/jina-colbert-v2","root_dir":"/data/state/rag_colbert"}' | jq
```

### Rollback

Point `COLBERT_PRELOAD_INDEX_DIR` in the rag-services env file at the previous
known-good bundle (a concrete `index_<timestamp>/colbert_index` path, since the
`index` symlink follows the newest build) and recreate ColBERT. Only the bundle
the current one replaced is kept; each switch removes the older ones. Put the symlink
path back afterwards. Then rebuild the web container if needed.

### Index Rebuild Triggers

Rebuild the sidecar index when any of these change:

- ColBERT model
- Chunking settings
- Tokenizer or runtime configuration

```bash
just catalog rag-colbert-index \
  --group <workflow_group_id> \
  --backend <workflow>/<model_component> \
  --rebuild
```

---

## Troubleshooting

**Container exits with "compute cap not compatible":** GPU architecture
mismatch. Check `nvidia-smi` and ensure the image supports your compute
capability.

**Model download stalls:** Check network inside the container. Delete the
model cache volume to force re-download:
`docker volume rm besedy_colbert_model_cache`

**ColBERT CLI says Docker service not running:** Start with
`just colbert-up`. For
index builds, ensure the `colbert-indexer` profile is available. Remove any
leftover `BESEDY_COLBERT_RUNTIME=isolated` -- that value is no longer supported.

**Output files owned by root:** Besedy launches workers with the calling
UID:GID. If ownership is wrong, check whether you ran a raw `docker run`
outside the Besedy runtime layer.
