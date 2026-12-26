# Besedy

**Turn recordings into a catalog you can listen to, read, and search.**

Besedy takes care of the work between raw audio and something people can
actually use. It catalogs recordings, prepares the audio, creates multilingual
transcripts, identifies speakers, and indexes spoken content for search. The
companion web app lets people listen, read along, and find moments across the
catalog.

Besedy is self-hosted and was built with Czech spoken-word collections in mind.
Languages and transcription backends are configurable, so the same workflow can
support multilingual catalogs.

[Maintainer deployment (sign-in required)](https://besedy.org) ·
[Get started](#get-started) ·
[Read the documentation](docs/README.md)

![Besedy event catalog showing synthetic demonstration data](docs/assets/besedy-event-catalog.png)

*Desktop and mobile views shown with entirely synthetic demonstration data.*

<table>
  <tr>
    <th>Browse events</th>
    <th>Listen and read along</th>
  </tr>
  <tr>
    <td><img src="docs/assets/besedy-event-catalog-mobile.png" alt="Besedy mobile event catalog showing synthetic demonstration data"></td>
    <td><img src="docs/assets/besedy-recording-mobile.png" alt="Besedy mobile recording and transcript view showing synthetic demonstration data"></td>
  </tr>
</table>

## What you can do with Besedy

- Bring a folder of recordings into a content-addressed catalog that detects
  duplicates and keeps track of processing state.
- Prepare and normalize audio before sending it to one or more transcription
  backends.
- Transcribe Czech and other languages with faster-whisper, WhisperX, NeMo
  Canary, or Qwen3-ASR.
- Separate speakers with pyannote and build a search index across transcripts.
- Browse recordings, stream audio, read transcripts, and search spoken content
  from the web app.
- Correct transcripts in the web app, save recordings for offline listening, and
  upload new recordings as an administrator.
- Connect AI agents through the read-only MCP server to inspect event and
  recording metadata, retrieve bounded transcript passages, and search across
  transcripts.

You can use the processing toolkit on its own or run it together with the web
app.

## How it fits together

This repository contains two parts:

- **Processing toolkit** (`besedy/`) — a Python CLI for cataloging, preparing,
  transcribing, diarizing, and indexing recordings.
- **Web app** (`web/`) — a Next.js interface for browsing the resulting catalog,
  listening to recordings, searching transcripts, and serving the authenticated
  MCP endpoint. See
  [web/README.md](web/README.md) for setup.

```text
recordings → catalog and prepare → transcribe and identify speakers
           → index transcripts → browse, listen, and search
```

## AI agent access (MCP)

The web service includes a remote, read-only
[Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server. It
serves event and recording metadata, bounded transcript passages and transcript
search, limited to released events and published recordings in the deployment's
catalog, for signed-in users with access to it. Clients need no Besedy package or checkout.

Access uses the same Google sign-in and preallowed-user admission as the web
app; no credential is pasted into the client. For the maintainer deployment:

```bash
# Codex CLI
codex mcp add besedy --url https://besedy.org/api/mcp
codex mcp login besedy    # only if the add did not start the OAuth flow

# Claude Code
claude mcp add --transport http --scope user besedy https://besedy.org/api/mcp
claude mcp login besedy
```

Use a current Codex CLI: `0.150.1` works; `0.144.6` fails after the OAuth
challenge with `No authorization support detected`.

The optional [`besedy-sources`](.agents/skills/besedy-sources) skill adds
automatic discovery and richer thematic presentation. The server is complete
without it, and installing the skill does not set up the MCP connection. In
Codex:

```text
$skill-installer Install the skill from https://github.com/lukleh/besedy/tree/main/.agents/skills/besedy-sources. Then add the Besedy MCP server at https://besedy.org/api/mcp and start its OAuth login.
```

See the [MCP server design](docs/web/mcp-server.md) for access rules and
self-hosted enablement, and [MCP tool notes](docs/web/mcp-tools.md) for what the
tool schemas do not say.

## Get started

### Prerequisites

- Python 3.13 (3.12 also works)
- [uv](https://github.com/astral-sh/uv) package manager
- [just](https://github.com/casey/just) command runner
- ffmpeg/ffprobe. Recordings are identified by their decoded audio, so only builds
  that decode exactly like the pinned test files are accepted. Homebrew's ffmpeg
  9.0.2 is not; see
  [troubleshooting](docs/troubleshooting.md#ffmpeg-cannot-reproduce-the-pinned-audio-hashes)

The above covers the core CLI. Transcription and diarization have extra
requirements (GPU, Docker, a Hugging Face token) — see
[Backends](#backends). The web app additionally needs Docker Engine with
Compose v2, Node.js 24 with npm, and `jq` — see [web/README.md](web/README.md)
and, for a new production host, [docs/bootstrap.md](docs/bootstrap.md) (the
full step order, GPU prerequisites, and an acceptance checklist).

### Setup

```bash
just setup
```

This installs the core CLI and dev tooling. The transcription and diarization
backends run in Docker. Optional extras: `just setup-ml` (speaker helpers and the
search index, which `run-pipeline` builds on a GPU host), `just setup-jobs`
(Prefect), `just setup-all`.

### Configuration

Every `catalog` command reads `besedy.toml`, which is not part of the checkout.
Create it before the first run:

```bash
mkdir -p ~/.config/lukleh/besedy
cp besedy.toml.example ~/.config/lukleh/besedy/besedy.toml
```

Then set `[paths].text_data_dir` (required — it is where catalogs and transcripts
are written) and `[paths].audio_artifacts_dir` (required — it is where staged and
archived audio is written); the other paths have working defaults. To keep the
config elsewhere, point `BESEDY_CONFIG` at it instead:

```bash
export BESEDY_CONFIG=/path/to/besedy.toml
```

See [`besedy.toml.example`](besedy.toml.example) for the full key reference and
the environment overrides.

### Basic workflow

```bash
# One-time bootstrap for a new catalog
just catalog create "/path/to/media"

# Routine ingest: add newly discovered recordings to the existing catalog
just catalog add

# Process pending recordings through the configured pipeline
just catalog run-pipeline
```

With no path argument, `catalog add` re-scans the `Scan Root` values already in
the catalog. Pass one or more paths to ingest a new location explicitly.

`run-pipeline` is the normal entry point. The commands you are most likely to
need besides it:

| Command | What it does |
|---------|--------------|
| `just catalog check` | Shows which recordings are missing audio, transcripts or speakers |
| `just catalog clean` | Lists entries whose source files are gone; `--execute` deletes them with their staged audio, transcripts and speaker detection results |
| `just catalog transcribe` | Runs only the transcription, for example with another backend |
| `just catalog diarize` | Runs only the speaker detection |
| `just transcribe-oneoff <audio>` | Transcribes a file without adding it to a catalog |
| `just analyze compare --hash <hash>` | Compares the transcripts of one recording across models |

`just catalog --help` lists the rest, and `--help` after a command describes its
options. In the pipeline, speaker detection runs only with `speakers = true` under
`[pipeline]`: a host that shows the web app's Speakers layer needs it, or new
recordings come without speakers.

### Web app

To try the web app on your own machine,
[start it with test data](web/README.md#try-it-with-test-data). It runs in Docker
with invented recordings and test users, so you need no catalog, GPU or Google
account. For a production host, follow
[docs/bootstrap.md](docs/bootstrap.md).

### Transcription language

Each `[[transcription_workflows]]` entry in `besedy.toml` sets its own language;
see [backends](docs/backends.md#transcription-language). The search index reads
one backend key, `RAG_BACKEND_KEY` in the web and ingest-worker env files, and
the key contains the language: when you change the language of the pipeline
faster-whisper workflow, change the key too, following
[Renaming a transcript backend key](docs/migrations/renaming-a-transcript-backend-key.md).
`run-pipeline` refuses a key that no pipeline workflow produces.

## Backends

### Requirements

The **core CLI** (cataloging, audio staging, loudness normalization, analysis) runs
on CPU with only Python + ffmpeg — no GPU or model downloads. The ML backends
are heavier:

- **GPU / Docker.** Transcription and diarization run as Docker images and
  require an **NVIDIA GPU with CUDA** plus the **NVIDIA Container Toolkit** (no
  CPU path). Only Gemini Transcribe, a remote service, needs no GPU. See
  [docs/backends.md](docs/backends.md).
- **Hugging Face token (gated models).** Speaker diarization and clustering use gated pyannote
  models: create a free Hugging Face account, accept the conditions on each
  model's page, and export `HF_TOKEN` before the first run. Transcription models
  are not gated.
- **Model downloads.** Models download from Hugging Face on first use and cache
  under `HF_HOME` (default `~/.cache/huggingface`); individual models can be
  several GB. See [Third-party models & licenses](#third-party-models--licenses)
  for the full list, licenses, and which are gated.

### Available backends

- **faster-whisper**: a fast Whisper implementation, the default for search
- **WhisperX**: Whisper with word-level alignment
- **NeMo Canary**: NVIDIA's multilingual model
- **Qwen3-ASR**: Qwen's multilingual model
- **Gemini Transcribe**: Google's remote service, off by default because it
  uploads the audio to Google (see
  [docs/backends.md](docs/backends.md#gemini-transcribe-remote-service))
- **pyannote**: speaker diarization

## Documentation

[docs/README.md](docs/README.md) lists everything. Good places to start:

- [Architecture](docs/architecture.md): how the pipeline is designed, and why
- [Backends](docs/backends.md): GPU setup, models and tuning
- [Bootstrap](docs/bootstrap.md) and [operations](docs/web/operations.md):
  installing and running a production host
- [Troubleshooting](docs/troubleshooting.md): common pipeline errors
- [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md): development
  conventions and checks

## License

Besedy is released under the [MIT License](LICENSE).

Note: the MIT license covers Besedy's own code — **not** the third-party models
or runtime dependencies it downloads. See
[Third-party models & licenses](#third-party-models--licenses) for the per-model
terms (some are gated or non-commercial) and [NOTICE.md](NOTICE.md) for the
repository's third-party-source attribution status.

## Third-party models & licenses

Besedy downloads speech, alignment, and RAG **models** that carry their own
licenses and access terms. Review these before use — especially for
**commercial** deployments:

| Model | Used for | License | Commercial | Gated (HF) |
|-------|----------|---------|:----------:|:----------:|
| `Systran/faster-whisper-large-v3` | faster-whisper transcription (default) | MIT | ✅ | no |
| `nvidia/canary-1b-v2` | Transcription (NeMo Canary) | CC-BY-4.0 | ✅ | no |
| `Qwen/Qwen3-ASR-1.7B` | Qwen3-ASR transcription | Apache-2.0 | ✅ | no |
| `mikr/whisper-large-v3-czech-cv13` | faster-whisper Czech variant (optional) | Apache-2.0 | ✅ | no |
| `comodoro/wav2vec2-xls-r-300m-cs-250` | WhisperX alignment (Czech) | Apache-2.0 | ✅ | no |
| `Qwen/Qwen3-ForcedAligner-0.6B` | Qwen3-ASR alignment | Apache-2.0 | ✅ | no |
| `pyannote/speaker-diarization-community-1` | Speaker diarization | CC-BY-4.0 | ✅ | **yes** |
| `pyannote/embedding` | Speaker embeddings | MIT | ✅ | **yes** |
| `jinaai/jina-colbert-v2` | **RAG ColBERT retrieval (default)** | **CC-BY-NC-4.0** | **❌ non-commercial** | no |
| `Alibaba-NLP/gte-multilingual-reranker-base` | RAG chunk tokenizer (tokenizer only) | Apache-2.0 | ✅ | no |

**⚠️ Only the default RAG retriever is non-commercial.** `jinaai/jina-colbert-v2`
is CC-BY-NC-4.0 (no commercial use); every other model above is
Apache-2.0 / MIT / CC-BY-4.0 (commercial-OK). For a commercial deployment, switch
the ColBERT model — set the `RAG_COLBERT_MODEL` environment variable or pass
`--rag-colbert-model <model>` (e.g. an Apache/MIT-licensed ColBERT such as
`colbert-ir/colbertv2.0`; verify its terms on the model card).

**Gated models.** `pyannote/speaker-diarization-community-1` and
`pyannote/embedding` require a free Hugging Face account, accepting the
conditions on each model page, and an `HF_TOKEN` before download.

**Attribution.** CC-BY, CC-BY-NC, Apache-2.0, and MIT all require retaining the
upstream copyright/license notices.

Licenses were verified from each model card; always re-check the card for the
authoritative, current terms. Not every model runs in every pipeline — the
transcription backends (faster-whisper / Canary / Qwen3-ASR) are alternatives,
so a given install pulls only a subset.
