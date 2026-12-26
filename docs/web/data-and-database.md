# Web Data Model and Database

How to change the database safely, and the rules behind the catalog and correction data
that the schema does not state. Tables and columns are in `web/prisma/schema.prisma`;
pipeline files are described in [../data-model.md](../data-model.md); choosing and
registering the deployment's catalog in [single-archive.md](single-archive.md).

## Catalog Data Model

The pipeline's CSV files are the source of truth for recordings. A sync copies them into
the database, and nothing else in the web app parses them.

### Sync Rules

- A sync owns only what the CSV files contain. It does not overwrite what people
  decide in the web app, with one exception: a recording that left the CSV files is also
  removed from its event, which can unrelease the event.
- Invalid input changes nothing: the last good data stays live, because an outdated
  catalog is better than an empty one.
- Start one with **Sync Catalog** in catalog management or `npm run catalog:sync` in
  `web/` (`--group <id>`, `--force`). It also runs when the server starts.

### Contracts shared with Python

Both sides are tested against the JSON files in `contracts/`. Change the file and both
sides together, and bump `SEGMENTATION_VERSION` when the segments would come out
differently ([ADR 0012](../adr/0012-correction-data-contract.md)).

### Correction Segmentation Contract

Segments follow the chunks the transcript was decoded in, because those chunks are later
the training samples. [ADR 0016](../adr/0016-correction-source-without-decoded-chunks.md)
covers sources without such chunks and
[ADR 0018](../adr/0018-correction-gaps-are-pieces.md) the gaps between segments.

### Correction Test Recordings and Training Export

Each catalog lists the recordings set aside for testing a fine-tuned model in
`<corrections root>/corrections_<catalog id>/test-recordings.json`:
`{"version": 1, "audio_hashes": [...]}`. Write it by hand on the host.

- Choose the recordings before their correction starts, and have them corrected whole.
- Add hashes, never remove them: a recording that once trained a model cannot test one.
- An empty list says on purpose that a catalog has none.

The training loop itself is in [training/README.md](../../training/README.md).

## Database

### Migration Workflow

Create a migration inside the development web container and commit its directory:

```bash
npx prisma migrate dev --name descriptive_name
```

Apply migrations with `just dev-migrate` in development, `just test-reset` in the test
stack and `just prod-migrate` in production (a deploy does it for you).

Prisma applies migrations in name order. If `main` gained a later one while your branch
was open, rename your directory to a current timestamp before merging. If your
development database already applied it, mark the new name applied with
`npx prisma migrate resolve --applied <new name>` and delete the old name's row from
`_prisma_migrations`. Never rename or delete a migration that is on `main`: production
has applied it under that name.

Development and test connect as the database superuser, so a missing privilege shows only
in production, where the web app runs as `besedy_app` and only `besedy_migrator` changes
the schema. CI's `correction-integration` job uses both roles for that reason.

### Safety Rules

> **WARNING: never run `prisma db push` or `prisma migrate reset` against a development
> or production database.** `db push` bypasses the migration history and `reset` drops
> the database. Only the E2E test database may be reset, with `just test-reset`.

To check for drift, run `npx prisma migrate diff --from-config-datasource --to-schema
prisma/schema.prisma --exit-code` (exit code 2 means a difference). It cannot see
triggers, views, CHECK constraints and partial indexes, which exist only in migration SQL.

### Current-schema baseline cutover

A database older than the baseline migration `20261108000000_current_schema` must adopt
it before any later migration and before the image changes. Do it in a maintenance window
with writers stopped and a verified backup:

1. With the migrator's `DATABASE_URL`, run `npm run db:baseline` in `web/`. It only
   checks. Stop and investigate anything it reports.
2. Run `npm run db:baseline -- --apply`, which records the baseline as applied.
3. As the superuser run `DROP EXTENSION IF EXISTS vector;`, never with `CASCADE`: an
   unexpected dependency must stop the cutover.
4. Take a new backup and test restoring it. Keep the old backup and image until then.

Stay on `postgres:18-bookworm`. An image built on another distribution brings another
libc, whose text ordering can break indexes even within one PostgreSQL version.

### Transcript Correction Tables

Correction work cannot be redone, so its history is never changed
([ADR 0006](../adr/0006-transcript-correction.md),
[ADR 0012](../adr/0012-correction-data-contract.md)). When you change this area:

- Keep the rules that must hold against concurrent requests in the database, not in
  application code. Prisma cannot express the partial unique indexes among them, so they
  are only in the migrations.
- Never let a delete cascade into correction data, and never rewrite its rows.
- Do not store the state of a span. It is derived from the decisions on its current
  revision, so an outdated approval cannot count.

**Staged audio of a live workspace is protected** by the `workspace.json` next to its
frozen source. If that file cannot be read, `catalog clean`, `catalog remove` and
`stage-audio --overwrite` stop for every catalog, because nothing could tell which audio
it protects; fix or restore the file the error names. A start that crashed can leave a
manifest without a workspace. The nightly `web/scripts/correction-integrity-check.sh`
reports it; remove it by hand.

A host job can start correction from a transcript other than the default one through
`POST /api/internal/correction/prepare`.

## Path Mappings

The catalog files hold host paths, and the containers see the same files elsewhere.
`BESEDY_PATH_MAPPINGS` translates them, so it has to change together with the volume
mounts; `web/.env.prod.example` shows the format. The longest matching prefix wins.
