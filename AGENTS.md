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
- `just setup`: lean core/dev environment (Python 3.13; ffmpeg/ffprobe required).
  `just setup-ml`, `setup-jobs` and `setup-all` add the optional ML, Prefect or all extras.
- `just catalog add [dir]`: routine ingest into an existing catalog. With no
  directory it re-scans the catalog's `Scan Root` values.
- `just catalog run-pipeline`: normal entry point for processing pending entries.
- `just catalog <command>`: lower-level bootstrap, maintenance, or recovery
  commands. Source of truth for the command surface: `besedy/cli/catalog.py`
  and `tests/test_cli_parser.py`.
- `just ingest-worker-run`: host-side Prefect worker for admin recording uploads,
  in the foreground (see `docs/web/recording-ingest.md`).
- `just catalog training-export --catalog-id <id>`: fine-tuning dataset from
  corrected transcripts; `training/` is the separate GPU-host uv project that
  trains on it (see `docs/web/data-and-database.md`).
- `just catalog gemini-finish <step> <audio hash>`: manual finish of a Gemini
  transcript; see `docs/gemini-finish.md`.
- `just analyze <command>`: analysis CLI wrapper (e.g. `just analyze validate`)
- `just catalog validate --input-path transcripts/`: validate outputs
- `just test` (or `uv run --locked --all-extras pytest`): run the full test suite
- `just ruff`: run Ruff lint checks across `besedy/`, `tests/` and `training/`
- `just ty`: run the Python type checker across `besedy/` and `training/`
- `bash scripts/check_compose_renders.sh`: render every Docker Compose stack from
  its example env file; CI runs it. New `docker-compose*.yml` files must be added
  to it.
- The faster-whisper and pyannote images run the checkout under Python 3.11, so
  avoid 3.12-only syntax (`type X = …`, PEP 695 generics) and library calls (for
  example `itertools.batched`) in code they import. CI checks only the syntax
  (`uv run --no-project --python 3.11 python -m compileall -q besedy`).
- `uv run pytest tests/test_pipeline_end_to_end.py`: `catalog create` →
  `run-pipeline`, then `add`, a killed backend, `check`, `clean` and `remove`,
  with real ffmpeg and fake backend containers. When a step's outputs or a
  backend's argv change, keep its fake (`FakeBackends`) in line. CI's Postgres
  job also reads the files of one of these tests into the web app with
  `npm run test:pipeline-output-smoke`; the script's header shows how to run it
  by hand.
- `just web-check`: TypeScript + ESLint + web unit tests
- Always run Python via `uv run python ...` or a `just` wrapper, never plain `python`.
- Optional pre-commit (Ruff): `uv tool install pre-commit && pre-commit install` (config in `ruff.toml`)
- Optional backend image builds: `docker compose -f backends/docker-compose.yml build <service>`
  (`whisperx`, `nemo`, `faster-whisper`, `qwen3-asr`, `gemini-transcribe`, `pyannote`)

### Web App (Docker)
- Prefer `just dev-up`/`dev-down`, `just prod-up`/`prod-deploy`, and `just test-up`/`test-reset`/`test-fixtures`.
- They wrap `scripts/run_web_compose.sh <development|production|test> [docker compose args…]`,
  the single source of truth for compose overlays, profile, and env file per mode;
  it validates the rendered resources before every command. Use it directly for
  anything the Justfile does not wrap. Only `--profile` may precede the Compose
  command; other global options are rejected.
- Ports (web / DB): dev 3001 / 5433, test 3002 / 5434, prod 3000 / 5432.
- Env files resolve through `scripts/resolve_web_env_file.sh`;
  `just env-check <dev|prod|test>` compares one with its template (see
  `docs/web/operations.md`).
- Next.js 16 uses `web/src/proxy.ts` instead of `middleware.ts`; keep auth/request interception there and use `proxy*` config keys in `web/next.config.ts`.

### Web Dependency Compatibility
- ESLint is on major 10. The React, import and jsx-a11y plugins brought in by
  `eslint-config-next` do not list it in their peer ranges yet, so
  `npm ls eslint` reports them as invalid; their rules work.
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
- Resolve config/XDG paths only via the canonical resolvers — `resolve_config_path()` / `_resolve_preferred_config_home()` in `besedy/config/settings.py` and `resolve_xdg_root()` in `besedy/core/paths_common.py`. Don't hardcode or re-derive `~/.config/lukleh/besedy` (or the `lukleh` namespace) elsewhere in `besedy/**/*.py`; `tests/test_config_guardrail.py` enforces this. The web app (`web/src/lib/runtime-paths.ts`) and the shell/compose env resolvers are separate single-source points.

## Testing Guidelines

- Framework: `pytest` (see markers in `pytest.ini`: `integration`, `slow`, `e2e`, `jobs`).
- Add unit tests for new behavior; if a test needs ffmpeg or external data, mark it appropriately.
- Examples: `uv run pytest -m "not slow" -q`, `uv run pytest tests/test_cli_parser.py -v`.
- Web unit tests: `npm run test` (from `web/`)
- CI runs the whole browser suite (desktop, Pixel 7 and iPhone 14 profiles) and
  `just mcp-smoke` against `web/.env.test.example` on every pull request that
  touches the web app or its test stack, and nightly on `main`
  (`.github/workflows/e2e-nightly.yml`, called from `ci.yml`). The required "web"
  check waits for it. The nightly run also fails on a test that passed only on a
  retry.

### Web E2E Tests (Playwright)

E2E tests run against a **production build** with security hardening (read-only
filesystem, dropped capabilities). Start the stack with `just test-up` first.
Run these from `web/`:

- `npm run test:e2e`: all tests, headless
- `npm run test:e2e:smoke` / `:desktop` / `:security`: `@smoke` tests, Desktop
  Chrome only, `@security` tests
- `npm run test:e2e:ui` / `:headed`: interactive UI mode, visible browser
- `npm run test:e2e:reset`: reset the database between runs
- `npm run test:e2e:generate`: regenerate the fixtures in
  `web/tests/e2e/fixtures/` (gitignored; requires `ffmpeg`)

Search in the test stack is answered by its `rag-mock` service
(`web/tests/e2e/rag-mock/`), never by the shared ColBERT container.

From the repository root: `just mcp-smoke` (isolated copy of the test stack),
`just device-check` (Android emulator and iOS Simulator on a Mac, by hand before
a deploy that touches playback or menus; see `web/TESTING.md`), `just test-down` (stop, keep data), `just test-down-clean` (also delete volumes).
Test output goes to `~/.local/state/lukleh/besedy/web/test-output/<timestamp>/`
by default.

**Test users (dev auth mode):** seeded in `web/prisma/test-data.ts`, with E2E
helpers in `web/tests/e2e/helpers/auth.ts`: `superadmin`, `admin`, one per
catalog role (`catalog_admin`, `curator`, `host`, `corrector`, `reader`,
`listener`), `downloader` (a reader with the `download_audio` extra),
`noaccess`, `pending`, `blocked`. Keep redirect behavior and auth edge cases out
of this file; see `docs/web/security.md`, `docs/web/architecture.md`, or the
route code.

**Product terminology:** Use **catalog** (Czech **katalog**) for the shared body
of events, recordings and transcripts. It is managed in the administration
(**Správa**, English **Admin**): access on **People** (**Lidé**, `/admin/people`), its
name, check rules and exports on **Catalog** (**Katalog**, `/admin/catalog`). Personal preferences remain **Settings**
(**Nastavení**).
Keep this distinct from pipeline archived audio, backup archives and archived
correction workspaces.

**Web API naming note:** `GET /api/archive` resolves the configured catalog;
content routes keep its source ID in the path, e.g. `GET /api/catalogs/:id/recordings`.
No route picks a catalog from `?group=` or a saved preference. Existing technical
`archive` names, including that endpoint, `npm run archive:register` and
`BESEDY_ARCHIVE_ID`, remain the current contract, but interface text and
documentation call the shared content the catalog. See `docs/web/single-archive.md`.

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

- **Catalog CSV paths (DB):** `workflow_group` columns, see the query below; source of truth: `web/prisma/schema.prisma`.
- **Transcript paths:** derived, never a per-source override; `transcripts_path` is unused historical data (see `docs/web/single-archive.md`).
- **Container path roots:** the resolved production env file (`BESEDY_WEB_ENV_PROD` or `~/.config/lukleh/besedy/web.env.prod`; template `web/.env.prod.example`) defines `DATABASE_URL`, the data directories, and optional `BESEDY_PATH_MAPPINGS` for host↔container path rewrites (see `docs/web/data-and-database.md`).
- **Connect to the prod DB** from the host (no container-name assumptions):
  `bash scripts/run_web_compose.sh production exec -T db psql -U besedy_app -d besedy`.
  Runtime `APP_ENV` does not select Docker resources. Migrations use
  `besedy_migrator` instead of `besedy_app`.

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
  `<workflow>/<output-component>/<audio_hash>/transcript.json`. Every
  transcription output component ends in `@lang-<code>` or `@lang-auto`; omitted
  `language` defaults to `cs` (`@lang-cs`). See `docs/data-model.md`; older
  unsuffixed trees follow `docs/migrations/renaming-a-transcript-backend-key.md`.
- Audio preparation is loudness analysis, then `stage-audio`; `run-pipeline` runs both.

## Commit & Pull Request Guidelines

- Commits: short imperative subject (≤72 chars), with a body explaining intent/impact when helpful.
- PRs: describe the change, link relevant issues, and include the exact verification commands you ran (e.g. `just test`).

## Agent-Specific Notes

- Create git worktrees under `~/worktrees/<repo>/<name>`, for example
  `git worktree add ~/worktrees/besedy/<name> -b <area>/<name> origin/main`,
  never next to or inside the main checkout (including the repo's `worktrees/`):
  its parent directory is backed up, and per-worktree `node_modules` and `.venv`
  trees would bloat that backup. Commits stay backed up through the shared object
  store. Remove a worktree once its branch is merged;
  `web/scripts/worktree-report.sh` lists the removable ones.
- Deployed web revision: `curl -s https://besedy.org/api/version | jq`
  (local container: `http://localhost:3000/api/version`).
- Does the live site work: `bash scripts/check_live_site.sh https://besedy.org`
  from anywhere, `just prod-check` on the production host (both read-only; see
  `docs/web/operations.md`).
- Prefer live source files over prose when checking fast-changing facts.
- Claude Code commands live in `.claude/commands/` and describe themselves in
  their frontmatter `description`; hooks are in `.claude/settings.json`.

## Important Constraints

1. **Speaker ID Scope**: Speaker identifiers (e.g., `SPEAKER_01`) are unique only within a single audio file.
2. **Loudness Normalization**: Staged audio targets -16 LUFS (acceptable range: -20 to -12 LUFS).
3. **Duration Format**: CSV durations use `HH:MM:SS`.
4. **Audio Hash Directories**: Transcript artifacts use the full 64-character audio hash as the leaf directory.
5. **Timestamped Outputs**: CLI commands that create output directories must follow the timestamp + symlink pattern (see CLI Output Conventions, including the `export-transcripts` exception).
6. **Audio Input Format**: All workflows expect 16kHz mono WAV; use `validate_mono_wav_16k()`.
7. **Workflow Registration**: Add the ID in `besedy/lib/backend_ids.py` and register it in `besedy/lib/workflow/config.py` and `runner.py` (see `docs/patterns.md`).
8. **Current Contracts Only**: Runtime code reads and writes only current formats,
   versions and canonical names. Migrate, rebuild or retire old data explicitly;
   do not add compatibility aliases, old-format fallbacks or multiple-version
   readers. Migration tools stay outside routine paths and are retired after
   their cutover. Keep current version markers and reject unsupported versions.
