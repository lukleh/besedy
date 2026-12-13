# Repository Guidelines

## Project Overview

Besedy is a multilingual speech-to-text toolkit with Czech-focused deployment
presets. It runs a content-addressed pipeline:
catalog → loudness/normalization → transcription/diarization → analysis/verification.
The primary identifier is the SHA-256 **audio hash** computed from decoded 16kHz mono PCM
audio under the explicit `pcm-s16le-16000hz-mono-sha256-v1` contract.

This file is the canonical guide for coding agents working in this repo, and the
only one they load by default. Keep shared operational facts here rather than
copying command tables or test-user matrices into provider-specific files.

## Project Structure & Module Organization

- `besedy/`: main Python package
  - `cli/`: command-line entry points (`catalog.py`, `analyze.py`)
  - `commands/`: subcommand implementations (`catalog/`, `analyze/`)
  - `workflows/`: transcription/diarization runners (e.g. `transcribe_*.py`)
  - `lib/`: core library (audio, data loading, validation, workflow orchestration)
  - `core/`: shared utilities and path/output conventions
- `tests/`: pytest suite (helpers in `tests/helpers/`)
- `contracts/`: data shared by the Python pipeline and the web app, checked by tests on both sides (see `docs/web/data-and-database.md`)
- `docs/`: architecture, data contracts, patterns, and web docs (start with `docs/README.md`)
- `web/`: web app (Prisma + PostgreSQL + Docker)
- Generated artifacts are typically gitignored: `transcripts_*`, `tmp/`, `logs/`

## Build, Test, and Development Commands

- `just --list`: discover available tasks
- `just setup`: install the lean core/dev environment with `uv sync` (Python 3.13; ffmpeg/ffprobe required)
- `just setup-ml`: add optional host-side ML helpers (RAG, speakers, workflow scripts)
- `just setup-jobs`: add optional Prefect jobs tooling
- `just setup-all`: install all optional extras into the host venv
- `just catalog add [dir]`: routine ingest into an existing catalog. With no
  directory it re-scans the catalog's `Scan Root` values.
- `just catalog run-pipeline`: normal operator entry point for processing
  pending catalog entries.
- `just catalog <command>`: run lower-level bootstrap, maintenance, or recovery
  commands (for example `create`, `merge`, `clean`, `remove`, `check`, `loudness`,
  `stage-audio`, `transcribe`, `diarize`, and `export-transcripts`).
  Source of truth for the complete command surface: `besedy/cli/catalog.py`
  and `tests/test_cli_parser.py`.
- `just ingest-worker-run`: run the host-side Prefect worker for admin recording
  uploads in the foreground (see `docs/web/recording-ingest.md`).
- `just catalog training-export --catalog-id <id>`: build a fine-tuning dataset
  from corrected transcripts (needs `BESEDY_INTERNAL_BASE_URL` and
  `BESEDY_JOB_SERVICE_SECRET`); `training/` is the separate GPU-host uv project
  that trains on it (see `docs/web/data-and-database.md`).
- `just catalog gemini-finish <step> <audio hash>`: the manual step that
  finishes a Gemini transcript (a report of gaps, then autocorrection); see
  `docs/gemini-finish.md`.
- `just analyze <command>`: analysis CLI wrapper (e.g. `just analyze validate`)
- `uv run python besedy/cli/catalog.py validate …`: validate outputs (e.g. `uv run python besedy/cli/catalog.py validate --input-path transcripts/`)
- `just test` (or `uv run --locked --all-extras pytest`): run the full test suite
- `just ruff`: run Ruff lint checks across `besedy/`, `tests/` and `training/`
- `just ty`: run the Python type checker across `besedy/` and `training/`
- `bash scripts/check_compose_renders.sh`: render every Docker Compose stack
  (web dev/test/prod, jobs, Prefect, RAG, backends) from its example env file;
  CI runs it. New `docker-compose*.yml` files must be added to it.
- CI also parses `besedy/` under Python 3.11
  (`uv run --no-project --python 3.11 python -m compileall -q besedy`): the
  faster-whisper and pyannote images run the checkout under 3.11, so avoid
  3.12-only syntax (`type X = …`, PEP 695 generics) in code they import. It
  checks syntax only; 3.12-only library calls (for example
  `itertools.batched`) still fail at run time in those images.
- `uv run pytest tests/test_pipeline_end_to_end.py`: `catalog create` →
  `run-pipeline` on generated audio with real ffmpeg, faking only the backend
  containers; CI runs it in its own step. When a step's outputs or a backend's
  argv change, keep its fake (`FakeBackends`) in line.
- `just web-check`: TypeScript + ESLint + web unit tests
- Always run Python code via `uv run python ...` (instead of plain `python ...`) unless using a `just` wrapper.
- Optional pre-commit (Ruff): `uv tool install pre-commit && pre-commit install` (config in `ruff.toml`)
- Optional backend image builds (one-time, as needed):
  - `docker compose -f backends/docker-compose.yml build whisperx`
  - `docker compose -f backends/docker-compose.yml build nemo`
  - `docker compose -f backends/docker-compose.yml build faster-whisper`
  - `docker compose -f backends/docker-compose.yml build qwen3-asr`
  - `docker compose -f backends/docker-compose.yml build gemini-transcribe`
  - `docker compose -f backends/docker-compose.yml build pyannote`

### Web App (Docker)
- Prefer `just dev-up`/`dev-down`, `just prod-up`/`prod-deploy`, and `just test-up`/`test-reset`/`test-fixtures`.
- Those wrap `scripts/run_web_compose.sh <development|production|test> [docker compose args…]`,
  which is the single source of truth for the compose overlays, profile, and resolved
  env file per mode. It also sanitizes inherited shell variables and validates the
  rendered project, container names, networks, runtime `APP_ENV`, and database
  volume before every command. Resource-shaping Compose global options are
  rejected; only
  `--profile` may precede the Compose command. Use it directly for anything the
  Justfile does not wrap:
  - Dev (port 3001): `bash scripts/run_web_compose.sh development up -d`
  - Prod (port 3000): `bash scripts/run_web_compose.sh production up -d`
  - Test (port 3002): `bash scripts/run_web_compose.sh test up -d`
- Env files resolve through `scripts/resolve_web_env_file.sh`; when one is missing it
  fails with the `.env.<mode>.example` template to copy and the target path.
  `just env-check <dev|prod|test>` compares an env file's key names with its
  template and exits with Compose's verdict; when Compose rejects an env file,
  the wrapper keeps Compose's error and prints the env file and template paths.
- E2E tests run against a **production build** with security hardening (read-only filesystem, dropped capabilities)
- Next.js 16 uses `web/src/proxy.ts` instead of `middleware.ts`; keep auth/request interception there and use `proxy*` config keys in `web/next.config.ts`.

### Web Dependency Compatibility
- Keep ESLint on major 9 until `eslint-config-next`'s React plugin supports
  ESLint 10.
- Before adopting TypeScript 6.1 or newer, confirm the parser brought in by
  `eslint-config-next` has a compatible peer range.
- Do not encode these compatibility notes as Dependabot `ignore` rules:
  ignores can also suppress security updates. Re-evaluate them during
  intentional manual dependency upgrades.

## Coding Style & Naming Conventions

- 4-space indentation; keep functions small and composable.
- Naming: `snake_case` for functions/variables, `PascalCase` for classes, constants in `UPPER_SNAKE_CASE`.
- Keep CLI modules thin: subcommand parsers are registered in `besedy/commands/*` (`register_parser`) and `besedy/cli/*` only assembles them; business logic lives in `besedy/commands/*` and `besedy/lib/*`.
- Prefer structured logging and clear error messages over ad-hoc prints.
- Use `load_json_utf8()` from `besedy/lib/data/encoding.py` for transcript JSON.
- Resolve config/XDG paths only via the canonical resolvers — `resolve_config_path()` / `_resolve_preferred_config_home()` in `besedy/config/settings.py` and `resolve_xdg_root()` in `besedy/core/paths_common.py`. Don't hardcode or re-derive `~/.config/lukleh/besedy` (or the `lukleh` namespace) anywhere else in the `besedy` Python package; `tests/test_config_guardrail.py` enforces this for `besedy/**/*.py`. (The web app has its own resolver, `web/src/lib/runtime-paths.ts`, and the shell/compose env resolvers are separate single-source points, not covered by this test.)

## Testing Guidelines

- Framework: `pytest` (see markers in `pytest.ini`: `integration`, `gpu`, `slow`, `e2e`).
- Add unit tests for new behavior; if a test needs ffmpeg/GPU/external data, mark it appropriately.
- Examples: `uv run pytest -m "not slow" -q`, `uv run pytest tests/test_cli_parser.py::TestCatalogParserStructure::test_subcommand_names -v`.
- Web unit tests: `npm run test` (from `web/`)
- Web E2E tests: `npm run test:e2e` (Docker-based, uses port 3002; production build with security hardening)
- CI runs `npm run test:e2e:smoke` and `just mcp-smoke` nightly against
  `web/.env.test.example` (`.github/workflows/e2e-nightly.yml`, also on demand);
  a change to that workflow file runs it on its own PR.

### Web E2E Commands (Playwright)
```bash
cd web

# Run tests (headless) against the standard stack started with `just test-up`
npm run test:e2e

# Specialized test runs
npm run test:e2e:smoke      # Quick smoke tests only (@smoke tag)
npm run test:e2e:desktop    # Desktop Chrome only
npm run test:e2e:security   # Security tests only (@security tag)

# Isolated MCP fixture + RAG mock (run from the repository root)
(cd .. && just mcp-smoke)

# Interactive modes
npm run test:e2e:ui         # Interactive UI mode
npm run test:e2e:headed     # With visible browser

# Environment management
npm run test:e2e:reset      # Reset database between runs
npm run test:e2e:generate   # Regenerate test fixtures
(cd .. && just test-down)     # Stop containers (keep data)
(cd .. && just test-down-clean)  # Stop and delete volumes
```

**Test Environment:**
- E2E tests run against a **production build** with security hardening
- Test web: http://localhost:3002 (dev: 3001, prod: 3000)
- Test DB: localhost:5434 (dev: 5433, prod: 5432)
- Test output: `~/.local/state/lukleh/besedy/web/test-output/<timestamp>/` by default (report, artifacts, results.json)

**Test Users (dev auth mode):**
- Source of truth: `web/prisma/test-data.ts` and `web/tests/e2e/helpers/auth.ts`
- Common seeded accounts: `superadmin`, `admin`, one per catalog role
  (`catalog_admin`, `curator`, `host`, `corrector`, `reader`, `listener`),
  `downloader` (a reader with the `download_audio` extra), `noaccess`,
  `pending`, `blocked`
- Keep redirect behavior and auth edge cases out of this file; those flows change
  more often than the seeded identities. Check `docs/web/security.md`,
  `docs/web/architecture.md`, or the relevant route/page code when you need the
  current UX behavior.

**Test Fixtures:** Generated automatically in `web/tests/e2e/fixtures/` (gitignored). Requires `ffmpeg`.

**Product terminology:** Use **catalog** (Czech **katalog**) for the shared body
of events, recordings and transcripts. Its management page is **Manage catalog**
(**Správa katalogu**); personal preferences remain **Settings** (**Nastavení**).
Keep this distinct from pipeline archived audio, backup archives and archived
correction workspaces.

**Web API naming note:** `GET /api/archive` resolves the configured catalog.
Existing content routes retain its source ID in the path, e.g.
`GET /api/catalogs/:id/recordings` for paginated recording entries. Catalog
list/create/discover and source deactivation APIs are retired; initial source
registration uses `npm run archive:register` (see `docs/web/single-archive.md`).
No route picks a catalog from `?group=` or a saved preference.
Existing technical `archive` names, including that endpoint, command and
`BESEDY_ARCHIVE_ID`, remain the current contract. Interface text and
documentation call the shared content the catalog.

## CLI Output Conventions (Required)

- Timestamp format: `YYYYMMDD_HHMMSS`.
- Output dirs follow `{base_name}_{timestamp}/` (see `docs/patterns.md`).
- Always create/update a symlink `{base_name}/` pointing to the latest timestamped dir.
- Extract timestamps from upstream artifacts (catalog CSV or transcripts dir).
- `export-transcripts` is the exception: it writes sidecars next to `transcript.json`
  and does **not** create a new timestamped output directory.
- Use helpers in `besedy/core/paths.py` and `besedy/core/symlinks.py`.

## Database Migrations (CRITICAL)

- NEVER use `prisma db push` or `prisma migrate reset` on real data.
- Create migrations with `npx prisma migrate dev --name <name>` in dev containers.
- Apply in dev with `npx prisma migrate deploy`; in prod use `just prod-migrate`.
- See `docs/web/data-and-database.md` for initial bootstrap and full procedures.

## Production DB & Catalog Paths (Reference)

- **Where catalog CSV paths live (DB):** `workflow_group` holds `archived_catalog_path`, `metadata_catalog_path`, and `duplicates_catalog_path`. Source of truth: `web/prisma/schema.prisma`.
- **Transcript binding:** `transcripts_path` is historical data. Runtime readers and workers derive the generation from the source ID, text-data root, and shared TOML `paths.transcripts_dir` parent (default `transcripts`); see `docs/web/single-archive.md`. Do not add a per-source override.
- **Where container path roots are defined:** the resolved production env file (`BESEDY_WEB_ENV_PROD` or `~/.config/lukleh/besedy/web.env.prod`; see template in `web/.env.prod.example`) defines `TEXT_DATA_DIR`, `AUDIO_DIR`, `ORIGINAL_AUDIO_DIR`, `UPLOADS_DIR` (admin recording uploads, shared with the host ingest worker), and optional `BESEDY_PATH_MAPPINGS` for host↔container path rewrites.
- **Existing path-mapping logic:** helpers that read production path mappings now use `BESEDY_WEB_ENV_PROD` or `~/.config/lukleh/besedy/web.env.prod`.
- **How to connect to prod DB (local host → prod container):**
  - Prefer service-based exec (no container-name assumptions):
    `bash scripts/run_web_compose.sh production exec -T db psql -U besedy_app -d besedy`
  - Container names follow the wrapper-controlled Compose instance (production DB: `besedy-production-db`); runtime `APP_ENV` does not select Docker resources.
  - Migrations use `besedy_migrator` instead of `besedy_app` (see `docs/web/data-and-database.md`).
- **App DB connection string:** `DATABASE_URL` in the resolved production env file (app user `besedy_app`).

### Common Read-Only Queries (prod)

- List catalogs and CSV paths:
  - `SELECT id, label, metadata_catalog_path, archived_catalog_path, duplicates_catalog_path, transcripts_path FROM workflow_group ORDER BY id DESC;`
- Metadata rows for a catalog:
  - `SELECT audio_hash, date_year, date_month, date_day, title, artist, part FROM audio_metadata WHERE workflow_group_id = '<catalog_id>' ORDER BY date_year, date_month, date_day;`

## Data & Workflow Notes

- Workflow IDs: `canary-nemo`, `canary-nemo-beam`, `faster-whisper`,
  `whisperx`, `qwen3-asr`, `gemini-transcribe`, `pyannote`;
  source of truth: `besedy/lib/backend_ids.py`.
- Transcripts live under
  `<workflow>/<output-component>/<audio_hash>/transcript.json` (sidecars
  `transcript.txt|srt|vtt`). Every transcription output component ends in
  `@lang-<code>` or `@lang-auto`; omitted `language` defaults to `cs` and uses
  `@lang-cs`. Older unsuffixed Czech trees are no longer written; renaming
  them follows `docs/migrations/renaming-a-transcript-backend-key.md`.
- The active audio-preparation path is loudness analysis followed by
  `stage-audio`; `run-pipeline` orchestrates it automatically.

## Commit & Pull Request Guidelines

- Commits: short imperative subject (≤72 chars), with a body explaining intent/impact when helpful.
- PRs: describe the change, link relevant issues, and include the exact verification commands you ran (e.g. `just test`).

## Agent-Specific Notes

- Create git worktrees under `~/worktrees/<repo>/<name>`, for example
  `git worktree add ~/worktrees/besedy/<name> -b <area>/<name> origin/main`,
  never next to or inside the main checkout (not as a sibling directory and
  not in the repo's `worktrees/`). The main checkout's parent directory is
  backed up, and per-worktree `node_modules` and `.venv` trees would bloat
  that backup. Commits stay backed up because worktrees share the main repo's
  object store. Remove a worktree once its branch is merged;
  `web/scripts/worktree-report.sh` lists the removable ones.
- Production web revision is exposed at `GET /api/version`.
- Fast check command:
  `curl -s https://besedy.org/api/version | jq -r '.commit, .commitShort, .buildTime, .environment'`
- Local container check:
  `curl -s http://localhost:3000/api/version | jq`
- Prefer live source files over prose when checking fast-changing facts. The current
  CLI surface is `besedy/cli/catalog.py`, command-name coverage is
  `tests/test_cli_parser.py`, seeded web auth users are `web/prisma/test-data.ts`,
  and web E2E auth helpers are `web/tests/e2e/helpers/auth.ts`.
- Claude Code commands and subagents live in `.claude/` and describe themselves
  in their frontmatter `description`; hooks are in `.claude/settings.json`.

## Important Constraints

1. **Speaker ID Scope**: Speaker identifiers (e.g., `SPEAKER_01`) are unique only within a single audio file.
2. **Loudness Normalization**: Staged audio targets -16 LUFS (acceptable range: -20 to -12 LUFS).
3. **Duration Format**: CSV durations use `HH:MM:SS`.
4. **Audio Hash Directories**: Transcript artifacts use the full 64-character audio hash as the leaf directory.
5. **Timestamped Outputs**: CLI commands that create output directories must follow the timestamp + symlink pattern; `export-transcripts` is the documented sidecar exception.
6. **Audio Input Format**: All workflows expect 16kHz mono WAV; use `validate_mono_wav_16k()`.
7. **Workflow Registration**: Add labels in `besedy/core/paths.py` and register in `besedy/lib/workflow/runner.py`.
8. **Current Contracts Only**: Runtime code reads and writes only current formats,
   versions and canonical names. Migrate, rebuild or retire old data explicitly;
   do not add compatibility aliases, old-format fallbacks or multiple-version
   readers. Migration tools stay outside routine paths and are retired after
   their cutover. Keep current version markers and reject unsupported versions.
