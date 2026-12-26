# ML Backends

How the ML backends are deployed and tuned. Config keys are described in
`besedy.toml.example`.

## Runtime Model

Transcription, diarization and ColBERT run in Docker. The local transcription models,
diarization and index builds need an NVIDIA GPU with CUDA and the NVIDIA Container
Toolkit; Gemini Transcribe is a remote service and needs no GPU. The CLI starts one container per
run with the caller's UID and GID. Model caches stay on the host, or in named
volumes, between runs.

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

### ColBERT Sidecar Architecture

`besedy-colbert` is a long-lived query server on the CPU, shared by development
and production web; an ephemeral GPU container, `colbert-indexer`, builds the
indexes. The test stack answers search from its own `rag-mock` and must never
query the shared container. The web app reaches ColBERT over the internal Docker networks;
the host port `127.0.0.1:8192` is for the host CLI only
([egress isolation](web/egress-isolation.md)).

**Preloading.** The first query against an index waits while the server loads it.
Set `COLBERT_PRELOAD_INDEX_DIR` in `~/.config/lukleh/besedy/rag-services.env`
(template `rag-services/.env.example`) to load it before the container reports
healthy. Point it at the `index` symlink
(`/data/state/rag_colbert/<wg_id>/<backend_slug>/<chunk_ver>/<model_slug>/index/colbert_index`),
not at an `index_<timestamp>/` folder: every index update writes a new folder and
moves the symlink, so a pinned folder warms an old build. A missing path only
logs a warning.

Start the container with the `just` recipes or
`scripts/run_rag_services_compose.sh`, not raw `docker compose`, which would skip
that env file.

`index_bsize=32` is the measured default. 16 and 8 reduced recall and did not
lower peak VRAM on the reference machine.

### Shared container ownership

`besedy-colbert` is one container with a fixed name that production and
development search both use, so `rag-services-up`/`-down` and
`colbert-up`/`-down` act on it from whichever checkout runs them. They refuse
when another checkout owns it and name that checkout; run the recipe there (on the
production host that is the `prod-colbert` worktree). Use `BESEDY_COLBERT_FORCE=1` only
when the shared container is safe to stop or replace, such as after its owning worktree
was removed.

## Configuration

### Gemini Transcribe (Remote Service)

`gemini-transcribe` uploads each recording to Google's Gemini API instead of running a
model on this host ([ADR 0015](adr/0015-remote-transcription-service.md)).

- **Audio leaves the host.** Enable it only for recordings that may be sent to Google. The
  paid tier does not use the audio to improve Google's products; the free tier does.
- **Keep `pipeline_default = false`.** Ingest fails when a default workflow produces no
  transcript, so an outage or an empty balance would block every upload.
- A recording the service cannot finish is sent, and paid for, again on every later run
  until it is finished with [`gemini-finish pieces`](gemini-finish.md#1-gaps) or removed.
- Export `GEMINI_API_KEY` in the shell that runs the pipeline.
- Changing the vocabulary does not redo existing transcripts; that needs `--overwrite`.
- Results are not reproducible: Google can change the model behind the same name.
- A 3.5 hour recording cost about 0.73 USD in December 2026.
- The transcript is raw until someone [finishes it](gemini-finish.md), which also makes it
  usable for a transcript check.

Build the image once: `docker compose -f backends/docker-compose.yml build gemini-transcribe`.

### Transcription Language

Each workflow in `besedy.toml` sets its own language, and detection has to be asked for
with `"auto"`. The language is part of the output path, so changing it starts a new set of
transcripts instead of mixing with the old one. To rename a tree without a language from
before September 2026, follow
[Renaming a transcript backend key](migrations/renaming-a-transcript-backend-key.md).

### Pauses

`[vad].min_silence_ms` splits segments: 200-300 ms suits rapid speech, 800-1000 ms
sparse dialogue.

## Verifying a backend image

After a change to a backend image or its runtime, run it on one real recording
through the main CLI, with a scratch config and scratch output roots:

- Run it twice. The second run must download nothing; if it does, the cache mount
  is broken. NeMo needs both the greedy and the beam workflow. One run is enough
  for `gemini-transcribe`, which loads no model.
- The output (`transcript.json` or `speakers.json`) exists, belongs to the calling
  user and not to root, and names a host path in `meta.audio_filepath` or
  `audio_file`, not `/workspace/...`.

## ColBERT Rollout

1. Make sure a complete bundle exists for the production catalog and backend.
2. Check `COLBERT_PRELOAD_INDEX_DIR`, then recreate the container:
   `bash scripts/run_rag_services_compose.sh up -d --build --force-recreate colbert`
3. Rebuild production web if it changed (`just prod-rebuild`).

Verify:

```bash
curl -s http://localhost:3000/api/version | jq          # web revision
curl -fsS http://127.0.0.1:8192/health | jq             # ColBERT healthy
curl -fsS http://127.0.0.1:8192/resolve \
  -H 'Content-Type: application/json' \
  -d '{"workflow_group_id":"<wg_id>","backend_key":"<bk>","colbert_model":"jinaai/jina-colbert-v2","colbert_root_dir":"/data/state/rag_colbert"}' | jq
```

### Rollback

With no index update running, point the `index` symlink back at the kept bundle, in the
folder that holds it:

```bash
ln -sfn index_<timestamp> index
```

The next search loads it. Leave `COLBERT_PRELOAD_INDEX_DIR` and
`active_<model_slug>.json` alone. Only the bundle the current one replaced is kept; each
switch removes the older ones.

### Index Rebuild Triggers

Rebuild after a change of the ColBERT model, the chunking settings, or the
tokenizer or runtime configuration, and
[periodically](rag-system.md#engine-caveats):

```bash
just catalog rag-colbert-index \
  --group <workflow_group_id> \
  --backend <workflow>/<model_component> \
  --rebuild
```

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
