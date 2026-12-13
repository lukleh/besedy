# Web Data Model and Database

For the staged deployment binding and read-only migration inventory, see
[single-catalog configuration](single-archive.md).

> **Last Updated:** 2026-04-04

How the web app models and serves catalog data (PostgreSQL + CSVs), database migration safety, and key environment configuration. For core pipeline data contracts (transcript schemas, storage layout), see [../data-model.md](../data-model.md).

---

## Catalog Data Model

### CSV Source Types

Each workflow group (catalog) is identified by a timestamp ID like `20251201_143022`. Three CSV types feed the web data layer:

| Type             | Pattern                                    | Required |
| ---------------- | ------------------------------------------ | -------- |
| Metadata catalog | `audio_catalog_<id>.csv`                   | Yes      |
| Archived catalog | `audio_catalog_<id>_loudness_archived.csv` | Yes      |

Optional artifacts: `audio_catalog_<id>_duplicates.csv` (duplicates), `transcripts_<id>/` (ASR output). CSV files are ingest input only -- API endpoints never parse them directly.

### Source registration

The website uses the explicitly configured catalog. For a new database, register
that source with `npm run archive:register`, supplying its paths as seen by the
web container. The command creates only the `BESEDY_ARCHIVE_ID` row and refuses
an existing ID; it does not discover sources, change grants or synchronize CSVs.
The command and configuration retain their existing `archive` names and refer
to the catalog's source binding. See
[catalog bootstrap](single-archive.md#registering-a-source-on-a-new-database).
The browser catalog-list, creation, discovery and deactivation endpoints have
been retired. Existing source records and their historical references remain.

### Sync Rules

CSV-to-DB sync stores a versioned SHA-256 generation fingerprint for the exact
source bytes that were parsed (`v6:sha256:<digest>`). Source snapshots are read
once per reconciliation, before the database transaction and advisory lock, so
fingerprinting and parsing cannot observe different file contents. A previous
fingerprint triggers one rebuild and validation under the current contract,
even when its bytes are unchanged. The `v6` cutover revalidates every source
against complete current headers and the decoded-audio hash algorithm below.

| Condition                        | Effect                                                   |
| -------------------------------- | -------------------------------------------------------- |
| Fingerprint unchanged            | Source skipped                                           |
| Changed metadata or archived CSV | Rebuild `catalog_entry`                                  |
| Changed duplicates CSV           | Rebuild `catalog_duplicate`, recompute `duplicate_count` |

Refreshing `catalog_entry` updates CSV-owned fields in place and removes only
recordings absent from both base sources. Existing publication flags and creation
timestamps are preserved, including publication changes committed during sync;
new recordings start unpublished.

Sync triggers:

- Startup reconciliation (web runtime, runs in the background after bootstrap)
- Admin endpoint: `POST /api/admin/catalog-sync`
- CLI: `npm run catalog:sync [-- --group <id>] [--force]`

`--force` bypasses fingerprint checks and rebuilds all tracked sources for the scope.

System administrators can inspect each source's latest sync result, last successful
sync, and error in catalog management beside **Sync Catalog**. The status endpoint,
`GET /api/admin/catalog-sync?groupId=<id>`, returns at most three source snapshots
for that catalog. It shares the sync command's system-admin authorization because
errors may name source paths. Catalog administrators do not receive these details
or the sync control. Older failed states have no recoverable last-success timestamp
and show it as unrecorded; later failures preserve the last recorded success.
Restoring the exact last successful source bytes clears the failed status after
reconciliation succeeds, without rebuilding the projection or advancing that
last-success timestamp.

Every reconciliation also removes orphaned event-recording assignments and
repairs events that lost their primary recording, even when all source bytes
are unchanged. A cleanup failure returns an error while preserving the committed
source fingerprints; the next normal reconciliation retries cleanup without
requiring `--force` or another CSV change.

### CSV Contract With the Python Writers

The columns the sync reads from each CSV kind are listed in
`contracts/catalog-csv.json`, together with the decoded-audio hash contract
(`Hash Algorithm`). `tests/test_catalog_csv_contract.py` checks that the real
Python writers emit them, and `web/tests/unit/catalog-csv-contract.test.ts`
checks that the sync reads exactly them, so renaming a column on either side
fails a test. Change the JSON together with both sides.
The JSON also distinguishes required headers from nonblank cells. The web image
uses a small runtime copy in `src/lib/catalog-sync/csv-contract.ts`, checked against
the canonical rules by the same contract suite; Python tests check the rules against
actual writer output.

Sync rejects CSV parsing errors, blank or duplicate column names, and sources
missing any current writer header, including `added_at`, `Hash Algorithm` in
metadata and the AAC copy columns in archives. Every row must contain a full
64-character hexadecimal hash and nonblank values in required path cells.
Metadata must name `pcm-s16le-16000hz-mono-sha256-v1` as its `Hash Algorithm`;
missing or unsupported algorithms fail validation before projection writes.
Duplicates may have a blank `Original Path` when the original is unknown; the
header remains required, and those rows are skipped by the web projection.
Headers ignore case and surrounding whitespace; hashes normalize to lowercase.
Optional cell values may be blank, but their headers are required. Invalid input
leaves the live projection and successful source fingerprints unchanged, even
when the row-count-drop override is enabled. Header-only CSVs remain valid empty
sources, subject to the existing row-count-drop guard.

`GET /api/health` reports the startup projection state (`ready`, `degraded`,
`running`, `disabled`, or `not-started`). By default a sync error is reported as
degraded while the last successful projection remains available. Set
`CATALOG_SYNC_REQUIRED_FOR_READINESS=true` to return HTTP 503 while the initial
projection is running or degraded. Requiring readiness while setting
`CATALOG_SYNC_STARTUP_ENABLED=false` is invalid and stops startup with a clear
configuration error.

### Correction Segmentation Contract

Correction spans are cut from the chunks a transcript was decoded in
(ADR 0012). A source that only carries the VAD regions, as top-level
`vad_segments`, is cut the same way, with each word placed by its start; a
word that starts more than a second from every region goes to no span
(ADR 0016). `contracts/correction-segmentation.json` holds the algorithm
version, its parameters, text-normalization examples and worked cases.
`tests/test_correction_segmentation.py` checks the Python reference
(`besedy/lib/correction_segmentation.py`, used by training export), and
`web/tests/unit/correction-segmentation-contract.test.ts` checks the web port
(`web/src/lib/correction/segmentation.ts`, used by workspace import). Change
all three together and bump `SEGMENTATION_VERSION` when the output changes.

The gaps between those spans (ADR 0018) have their own small contract,
`contracts/correction-gaps.json`: the minimum length and worked cases, checked
by the same two test files' neighbours (`tests/test_correction_segmentation.py`
for `gap_bounds`, `web/tests/unit/correction-gaps.test.ts` for `computeGaps`).

### Correction Test Recordings and Training Export

Each catalog lists the audio hashes set aside for testing a fine-tuned model
(ADR 0012) in `<corrections root>/corrections_<catalog id>/test-recordings.json`,
as `{"version": 1, "audio_hashes": [...]}`. The list is this deployment's data,
not the repository's: it sits next to the corrections it protects and is backed
up with them. The recordings are chosen before correction starts and corrected
whole; none of their chunks ever trains a model. The file is written by hand on
the host; a hash is added and never removed.

`catalog training-export --catalog-id <id>` (`besedy/commands/catalog/training_export.py`,
`besedy/lib/correction_training.py`) asks the web for the corrected chunks that
may train a model (`GET /api/internal/correction/training-export`, authorized
by the job-service secret, optionally `&audioHash=` for one recording) and
rebuilds each chunk's audio from the staged WAV exactly as the model was given
it, labelled with its spans' corrected texts. The host running it needs
`BESEDY_INTERNAL_BASE_URL` and `BESEDY_JOB_SERVICE_SECRET` in its environment.
Every staged WAV is hashed and compared with what the web recorded
(`--skip-audio-hash` trusts the size only); recordings in the catalog's list
get `split: test`. A catalog without that file is refused, so the test set is
chosen before the first export (an empty list says a catalog has none on
purpose); `--test-recordings` names another list, `--no-test-recordings` sets
nothing aside for an experiment, and `--audio-hash`
(repeatable) fetches a large catalog piecewise. The dataset goes under
`<audio artifacts root>/training/training_export_<timestamp>/` with a
`training_export` symlink: `audio/*.wav`, `manifest.jsonl`, `export.json` (what
the web listed, including excluded chunks and why) and `dataset.json` (policy,
including where the test list came from, and counts). Each manifest row also
carries the chunk's `machine_text` (the production transcript the correctors
started from) and `revision_origins`, so the machine-vs-human baseline can be
scored from the dataset alone. `training/` is a separate
uv project (`cd training && uv run train_whisper_lora.py --data <dataset> --out <run>`)
that fine-tunes Whisper large-v3 with LoRA on such a dataset, scores it before
and after on a dev set of whole recordings carved out of the train split, and
writes a merged checkpoint for `backends/faster-whisper/convert_model.sh`; its
dependencies (CUDA torch) resolve on Linux only.
`catalog training-eval` (`besedy/commands/catalog/training_eval.py`) scores any
CTranslate2 model on the dataset's test chunks through the production decode
path (`besedy/workflows/eval_faster_whisper.py` in the faster-whisper image,
with the options of `besedy/lib/workflow/faster_whisper_options.py`) and
`--compare` prints one table over saved reports; the normalizer and WER/CER
every score uses live in `besedy/lib/asr_evaluation.py`. `training/README.md`
walks through export, train, convert, eval and compare.

### CatalogEntry Join Contract

`catalog_entry` is materialized by sync as a full-outer-join of the metadata and archived CSVs:

- **Join key:** `Hash` -> `audio_hash`
- **Duplicate handling:** Duplicate `Hash` in either metadata or archived CSV is a sync error
- **Actionable flag:** `is_actionable = has_archived AND has_metadata`
- **Publication:** `is_published` is admin/owner-managed, defaults to `false` for new hashes
- **Listener visibility:** `is_actionable AND is_published`
- **Duration precedence:** metadata `Duration` first, then archived `Duration`
- **Path resolution:**
  - `compressed_path` from archived `Compressed Path`
  - `compressed_aac_path` from archived `Compressed AAC Path`, the AAC-in-MP4 copy that
    `catalog archive` writes next to the Opus WebM (#291); `NULL` when the column is
    missing or blank, and the WebM is then the only file
  - `original_path` from metadata full/original path when available, otherwise archived `Original Path`

Rows missing from one source still exist in `catalog_entry` but remain non-actionable.

### Lookup Reference Counts

Lookup collection counts join `audio_metadata` to `catalog_entry` on both catalog
ID and audio hash, so orphan metadata and other catalogs do not contribute.
Single-lookup reads and mutations resolve catalog access without enumerating
recordings.

### Audio Source Resolution

When serving audio, the app resolves the source from the `source` query
parameter:

1. **Archived** (compressed, the default) -- primary playback source
2. **Original** -- uncompressed source for download

Only `source`, `format`, `download` and `local` query parameters are accepted,
and each may occur once. The retired `listening` source, `variant` and `group`
parameters, unknown parameters and duplicate parameters return `400`.
`download` accepts `true` or `false`; the local player may add `local=1`, which
does not change the served bytes.

There is no per-recording source preference. The retired
`user_preferences.settings.audioSources` key is removed by the archive-selection
cleanup migration.

Independently of the source, `format` picks the file: `webm` (default), the Opus
archive every recording has, or `aac`, its AAC-in-MP4 copy (`compressed_aac_path`,
#291) for browsers that cannot stream WebM. An unavailable AAC copy returns
`404`, and `format=aac` with `source=original` returns `400`. `/audio/sources` lists
the `formats` each source can be served in, so clients only ask for copies that
exist.

---

## Database

Besedy uses PostgreSQL with Prisma ORM. Schema: `web/prisma/schema.prisma`. Migrations: `web/prisma/migrations/`.

### Migration Workflow

**Create a migration** (development only):

```bash
npx prisma migrate dev --name descriptive_name
```

Run from inside the web container. Commit the new migration directory.

Prisma applies pending migrations in name order, so a new migration's
timestamp must be later than every migration on `main`. If `main` gained a
later migration while your branch was open, rename your migration directory to
a current timestamp before merging. Rename it before applying it to the dev
database if you can. If the dev database already applied it, it would run the
SQL again under the new name: mark the new name applied with
`npx prisma migrate resolve --applied <new name>` and delete the old name's row
from `_prisma_migrations`. CI enforces this for directories a pull request adds
(`scripts/check_migration_names.sh`). Migrations already on `main` must not be
renamed or deleted, because production has applied them under those names; CI
fails on that too. The reviewed current-schema baseline below is the one explicit
history cutover; its manifest pins the complete retired set and SQL checksums.

### Current-schema baseline cutover

Fresh installations apply `20261108000000_current_schema` directly on standard
PostgreSQL 18. The baseline includes the current consent triggers, usage view,
partial indexes and correction CHECK constraints. Retired RAG tables and their
pgvector bootstrap dependency are absent. The old SQL remains in Git history.

The server image is `postgres:18-bookworm`, preserving Debian 12 and its
glibc/locales when reusing the existing database volume. Keep that distribution
pin: switching libc versions can invalidate collation-dependent indexes even
within the same PostgreSQL major version.

Existing installations must adopt this baseline **before applying later
migrations or switching the database image**. Use the existing stopped-writer,
verified-backup maintenance procedure:

1. Select the production migrator `DATABASE_URL` explicitly, as `just prod-migrate`
   does. From `web/`, run `npm run db:baseline`. This is read-only and verifies
   all 69 completed migration records plus a schema fingerprint covering columns,
   constraints, indexes, functions, triggers (including internal foreign-key
   enforcement), views, enum values and sequences.
2. Run `npm run db:baseline -- --apply`. It repeats the checks and uses
   `prisma migrate resolve --applied 20261108000000_current_schema`. It does not
   replay DDL, rewrite application rows or delete prior migration history.
3. As the database superuser, remove the unused extension before the database
   image changes: `DROP EXTENSION IF EXISTS vector;`. Use RESTRICT (the default),
   never CASCADE; unexpected dependencies must stop the cutover.
4. Take and restore-test a post-cutover backup, then continue the normal
   migration/deployment procedure. New backups restore with `postgres:18-bookworm`.

The manifest records the one observed empty historical checksum explicitly;
all other retired records must match their source checksums. Owners/grants and
extension-owned functions are excluded from the structural fingerprint because
the normal role/bootstrap procedure manages them. Enum values are compared as
sets; historical ordering of the same values differs between fresh and existing
databases. Application data is never included in the fingerprint.

An unfinished migration, unknown migration, changed checksum or structural drift
fails the adoption check. Already-adopted databases are a no-op. Merge the
baseline cutover before other pending schema changes so the retired schema is
still the state being verified.

**Apply migrations:**

| Environment | Command                                                     |
| ----------- | ----------------------------------------------------------- |
| Development | `npx prisma migrate deploy` (inside web container)          |
| Test        | `just test-reset` (disposable E2E database on port 5434)    |
| Production  | `just prod-migrate` (uses dedicated `besedy_migrator` user) |

Production runs with least-privilege `besedy_app` for the web process; only the migrator role applies schema changes.
Development and the E2E test stack connect as the database superuser. CI's
migration job (`correction-integration` in `.github/workflows/ci.yml`) creates
both roles with `web/init-db-users.sh`, applies the migrations as
`besedy_migrator`, applies the same `besedy_app` grants as `just prod-migrate`
(including the `audit_log` DELETE revoke) and runs the correction smoke check
as `besedy_app`, so a privilege problem fails there rather than at deploy.

### Safety Rules

> **WARNING: Destructive operations can cause irreversible data loss.**
>
> The following commands must NEVER be run against development, test (non-disposable), or production databases:
>
> - `prisma db push` -- bypasses migration history, causes drift
> - `prisma migrate reset` -- drops and recreates the entire database
>
> These are acceptable ONLY in:
>
> - Disposable local experimentation (non-shared)
> - The E2E test database via `just test-reset`

> **Environment access rules:**
>
> | Environment | Allowed Operations                                              |
> | ----------- | --------------------------------------------------------------- |
> | Development | `migrate dev` (create), `migrate deploy` (apply), Prisma Studio |
> | Test (E2E)  | `test-reset` (full reset OK -- disposable)                      |
> | Production  | `migrate deploy` ONLY via `just prod-migrate`                   |

Additional constraints:

- Schema drift check: `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` (exit code 2 means the database and the schema differ). CI runs it on a freshly migrated database. It covers what Prisma models; triggers, views and CHECK constraints that exist only in migration SQL are outside it.
- If "relation does not exist" errors appear, run `npx prisma migrate deploy` against the target environment
- Backups: daily `besedy_YYYYMMDD_HHMMSS.sql.gz` into `BACKUP_DIR` via the one-shot backup service, run by the host snapshot job (see `web/setup/backup/README.md`)

### Current audit payload contract

Every audit record stores the current `details.audit` envelope (version 1)
and matching domain, subject type, outcome and version columns. The database
requires the summary and actor/subject snapshots, including for global or
anonymous events whose user, subject ID or catalog ID is legitimately absent.
The canonical audit migration validates existing records and fails on missing
or inconsistent metadata; it does not infer historical identities or rewrite
history. Investigate invalid rows before applying the migration.

The opt-in PostgreSQL upgrade tests run against a disposable database migrated
to the version immediately before this constraint. Set
`BESEDY_AUDIT_MIGRATION_TEST_DATABASE_URL` to the explicitly named
`besedy_audit_migration_test` database and run
`npx vitest run tests/unit/audit-postgres.test.ts --project=node` from `web/`.
CI provisions that separate database from the preceding migrations and runs
all upgrade cases in the correction integration job. Each scenario rolls its
data and DDL back.

### Key Tables

| Table                                | Purpose                                          |
| ------------------------------------ | ------------------------------------------------ |
| `workflow_group`                     | Catalog registration                             |
| `catalog_entry`                      | Materialized metadata + archived join            |
| `catalog_duplicate`                  | Duplicate rows from duplicates CSV               |
| `catalog_sync_state`                 | Source fingerprint + status tracking             |
| `catalog_access`                     | User-to-catalog grants with access levels        |
| `audio_metadata`                     | Curated metadata per recording                   |
| `users`, `accounts`, `sessions`      | Better Auth identity/session tables              |
| `user_preferences`                   | Active catalog, theme, settings                  |
| `audit_log`                          | Security and access event log                    |

### Transcript Correction Tables

Human transcript correction ([ADR 0006](../adr/0006-transcript-correction.md),
with the data contract of [ADR 0012](../adr/0012-correction-data-contract.md))
keeps current projections and immutable history side by side. PostgreSQL is
authoritative for work in progress; the rendered artifacts are immutable files.

| Table                         | Purpose                                                            |
| ----------------------------- | ------------------------------------------------------------------ |
| `transcript_workspace`        | One correction over a frozen machine source, plus its two pointers, its segmentation and its staged audio |
| `transcript_span`             | One piece of a check with fixed boundaries and a current revision: a segment (a run of VAD regions inside one decoded chunk, with its machine words) or a gap of at least 10 s between segments (ADR 0018) |
| `transcript_span_revision`    | Immutable normalized text, chained to its predecessor, with its origin and guide revision |
| `transcript_span_decision`    | Immutable approve / disapprove / withdraw by one person, with how much of the span they heard |
| `transcript_span_flag_event`  | Immutable set / clear of one flag on a span's audio                 |
| `transcript_gap_mark_event`   | Retired (ADR 0018): marks made on gaps before they were pieces. Read only by `npm run correction:store-gaps`; dropped with that tool after the cutover |
| `transcript_contributor_consent` | A person's acceptance of the contributor terms, with the text they saw |
| `transcript_workspace_presence` | Who has a workspace open now and on which span; advisory, expires on its own, not correction data |
| `transcript_span_comment`     | Optional discussion, recording the revision its author saw         |
| `transcript_publication`      | One immutable snapshot, the job that activates it, and what search reported |
| `transcript_publication_span` | The exact revision used for every span in a publication            |
| `transcript_guide_revision`   | Immutable versions of the catalog correction guide                 |

Three invariants live in the database rather than in application code, because
they have to hold against concurrent requests:

- **One live workspace per recording.** A partial unique index over
  non-archived rows, so the exceptional archive-and-recreate path keeps every
  abandoned workspace for audit. Prisma cannot express a partial index, so it is
  created in the migration and not declared in `schema.prisma`.
- **One publication in flight per workspace.** A partial unique index over
  `PENDING`, `ACTIVATING` and `ROLLING_BACK`, which is also what locks the
  workspace against writes while a snapshot is being materialized, activated
  or rolled back.
- **One decision per idempotency key.** `UNIQUE (workspace_id, actor_key,
  idempotency_key)`, keyed on the immutable actor rather than the nullable
  account reference, so a double-click or a retried request cannot record the
  same decision twice even after the account is deleted.

ADR 0012 adds checks that keep the correction data complete: a workspace's
segmentation and staged-audio columns, and a span's chunk and region columns,
are set together (or not at all on a workspace started before the contract);
only a `SUGGESTION` revision names a backend; a decision's playback (heard
share of the span and both playback rates) is recorded whole or not at all.
Foreign keys among the correction tables, and from catalogs to them, are
`RESTRICT`, so deleting a catalog or a workspace cannot delete correction work.

Starting a workspace requires the starter's contributor consent and a saved
catalog guide revision, cuts spans with `contracts/correction-segmentation.json`'s
rules, fingerprints the staged audio named by the source's
`meta.audio_filepath`, and writes `workspace.json` next to the frozen source.
That manifest (status, segmentation version and staged-audio identity) is what
the Python side reads to keep the staged audio of a live workspace unchanged:
`catalog clean` and `catalog remove` keep those files and report them, and
`stage-audio --overwrite` reuses them instead of staging them again
(`besedy/lib/correction_guard.py`). The manifest is written with
`status: "starting"` before the database rows and rewritten as `"active"` once
they are committed; the guard protects the audio of both, however old. A start
that crashes before its commit leaves an orphan manifest, which the nightly
integrity check reports for removal by hand. One that crashes after its commit
is finished the next time the workspace is locked: `lockWorkspace` rewrites a
`starting` manifest of a live workspace as `active`. A manifest that cannot be
read stops those commands for every catalog, not only its own, because nothing
could then tell which audio it protects; the error names the manifest to fix or
restore.

People start a workspace from the default machine transcript. A host job can
start one from a named transcript with `POST /api/internal/correction/prepare`
(job-service secret; `catalogId`, `audioHash`, `sourceBackend`). It runs the
same start with no person as the starter. With `archiveReason` it archives the
recording's live workspace, whatever that was built on, in the same
transaction that creates the new one, so a failed start leaves the old
workspace live (ADR 0016). A workspace that holds text, decisions, comments or
flags by people is replaced only when the call also sets `archiveHumanWork`;
otherwise it answers `WORKSPACE_HAS_WORK`.

#### Storing the gaps of existing checks (ADR 0018 cutover)

A workspace started before gaps were pieces has none stored. After the
migration `20261213150000_correction_gap_pieces` is applied, store them once:

```bash
cd web
DATABASE_URL=... npm run correction:store-gaps              # reports, writes nothing
DATABASE_URL=... npm run correction:store-gaps -- --apply
```

It prints one JSON line per live workspace (`stored`, `already_stored`,
`no_gaps` or `failed`) and exits 1 when any workspace could not be handled. It
reads each workspace's staged audio at its recorded path for the audio's
length and refuses a file that is not the recorded size; `--map-path FROM=TO`
rewrites a leading directory where this machine sees it elsewhere, and
`--workspace <id>` limits the run to one workspace. Run it where the staged
audio is readable, with the Node version the web app is built with and a
`DATABASE_URL` that reaches the database from there (the web env file's host
name resolves only inside the Compose network). A workspace with a
publication in progress is reported as `failed` and converted by the next
run. A second
run changes nothing. Per workspace, in one transaction under the workspace
lock, it inserts the gap rows with an empty machine revision, renumbers
`ordinal` over all pieces in the order of the recording, and updates the
workspace's piece count and duration; it commits only if the result is in
order with the same segments. Marks made on gaps before they were pieces
(`transcript_gap_mark_event`) are not converted: each line lists the ones
still standing as `oldMarks`, with their place, kind and author, for a person
to say again on the gap. Until it has run, a live check shows its segments only, and the
nightly integrity check reports the missing gaps. Take a database backup
first, as before any deploy. The tool and the retired table are removed once
no live workspace is left without stored gaps.

Two more guards keep the correction data as it was recorded:

- `web/tests/unit/correction-migration-guard.test.ts` fails on any migration
  after the contract that drops, renames or retypes a correction column,
  deletes or rewrites correction rows, or makes deletes cascade into them. The
  sole pinned exception is the guarded retirement of unused pre-contract machine
  snapshots described in ADR 0012.
- CI also runs `npm run test:correction-contract-migration` against a separate
  disposable `besedy_contract_migration_test` database prepared with only the
  migrations preceding the current-contract cutover. Its rollback scenarios
  check that protected work aborts the upgrade and current workspaces survive.
- `web/scripts/correction-integrity-check.sh`, run nightly from the host's
  cron, checks every live workspace: the frozen source against its
  fingerprint, the stored spans and their original text against a fresh
  segmentation of it, the stored gaps against the ones between those spans
  in the staged audio, every piece's ordinal against its place in the
  recording, the staged
  audio's size (and its SHA-256 on one night a week per workspace,
  `AUDIO_HASH_EVERY_DAYS`), the manifest, and every revision against its text
  hash. An unsupported segmentation version fails and requires migration.
  It also reports orphan manifests: `starting` or `active` ones with no live
  workspace in the database. It mails `ALERT_EMAIL` when anything differs or
  the check cannot run.

Fingerprinting the staged audio reads the file through the container's path
rules, so the host staged-audio tree
(`<audio artifacts root>/audio_staged_<timestamp>/`) must lie inside the
directory mounted as `AUDIO_DIR` and its host prefix must be covered by
`BESEDY_PATH_MAPPINGS`. Otherwise starting a workspace fails with
`STAGED_AUDIO_MISSING`. The staged WAV's own duration is also compared with the
source's `meta.duration`; a difference above 50 ms fails with
`STAGED_AUDIO_MISMATCH`.

Span state is never stored. It is derived from the decisions bound to a span's
**current** revision, so a superseded approval cannot count and no status
column can drift from the decisions underneath it.

The existing `reader_publication_id` and `search_publication_id` columns now
represent one logical publication. Publish sets both together; Unpublish clears
both and starts the durable index sync back to the original machine transcript.
The storage columns remain in place, so this behavior change needs no schema
migration or rewrite of correction history. A historical disagreement must be
resolved through Unpublish before another publication can start.

Neither pointer moves until the search index has caught up. A publication in
`ACTIVATING` carries `index_job_id`, the Prefect flow run asked to sync the
recording, and receives `search_source_fingerprint` and `search_source_path`
from that run's completion report; the pointers move only when the reported
path is this publication's own artifact. `search_withdrawal_job_id` plays the
same role for a withdrawal from search. The wiring is described with the
pointer file in [Data model](../data-model.md#publication-waits-for-the-index).

---

## Configuration

### Data Directories

| Variable             | Purpose                                      |
| -------------------- | -------------------------------------------- |
| `BESEDY_BASE_DIR`    | Additional allowed data root for web path validation |
| `TEXT_DATA_DIR`      | Catalogs and transcripts                     |
| `AUDIO_DIR`          | Streamable (compressed) audio                |
| `ORIGINAL_AUDIO_DIR` | Downloadable original audio                  |
| `ARTWORK_DIR`        | Writable artwork storage                      |
| `SOURCES_DIR`        | Writable recording sources storage           |
| `CORRECTIONS_DIR`    | Writable transcript-correction storage, shared with the host worker |

Inside the container the correction tree is `[paths].corrections_dir` of the
container toml, `/data/corrections`, which Compose binds to `CORRECTIONS_DIR`.
The default of `<text_data_dir>/corrections` only suits a host-run web app,
because the container mounts `TEXT_DATA_DIR` read-only. The host worker reads
the same tree through the host `besedy.toml`; host-run Python tooling can
override it with `BESEDY_CORRECTIONS_ROOT`.

### Path Mappings

`BESEDY_PATH_MAPPINGS` rewrites host paths found in CSV entries to container-accessible paths at runtime:

```
BESEDY_PATH_MAPPINGS=/srv/besedy/audio=/data/original,/srv/besedy/text=/data/text
```

Each entry is `<host_prefix>=<container_prefix>`, comma-separated, split on the first `=` (a container path may contain one). The app applies these rewrites before path validation. Rules:

- Use full path-prefix boundaries (not fragments that could match unrelated paths)
- The longest matching prefix wins, whatever the order of the entries
- Keep mappings aligned with Docker volume mounts
- `BESEDY_ALLOWED_PATHS` can extend the set of container paths that pass validation

### Other Key Variables

| Variable                           | Notes                                          |
| ---------------------------------- | ---------------------------------------------- |
| `APP_ENV`                          | `development`, `test`, or `production`         |
| `DATABASE_URL`                     | PostgreSQL connection string (per-environment) |
| `AUTH_URL` / `NEXT_PUBLIC_APP_URL` | Must match in production                       |
| `BESEDY_CONFIG`                    | Path to mounted `besedy.toml`                  |

Full variable listings are in the `.env.*.example` files under `web/`.

### Environment File Resolution

Env files are resolved by `scripts/resolve_web_env_file.sh` with this policy: explicit `BESEDY_WEB_ENV_*` override, otherwise `~/.config/lukleh/besedy/web.env.<env>`. The `.env.*.example` templates in `web/` document every supported variable; `just env-check <dev|prod|test>` compares a resolved env file's key names with them (see `docs/web/operations.md`).
