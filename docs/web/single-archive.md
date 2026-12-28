# Deployment catalog binding

Each deployment serves one catalog, named by `BESEDY_ARCHIVE_ID`. The reasons are in
[ADR 0014](../adr/0014-single-archive-event-listening.md).

## Terminology

- **Catalog** (**Katalog** in Czech): the shared body of events, recordings and
  transcripts that people browse, listen to, read and search.
- **Event**: what people browse and listen to. It can have several recordings and offers
  its preferred one.
- **Recording**: one exact audio capture. Transcripts belong to recordings.
- **Source**: the pipeline catalog, identified by its timestamp, that feeds the website.

The code often says "archive" for the catalog, as in `BESEDY_ARCHIVE_ID`, `/api/archive`
and the MCP `archive` field. Those names stay. The pipeline's **archived audio**
(`catalog archive`), backup archives and archived correction workspaces are other things.

## Required configuration

Set the same `BESEDY_ARCHIVE_ID` in the web, jobs and host-worker env files before
starting them. There is deliberately no default and no fallback to the newest source: a
wrong guess would show people the wrong catalog. Only the web app can check that the
source exists, because the jobs API and the worker have no database access.

## Registering a source on a new database

Apply the migrations first. `DATABASE_URL` must already point at the intended database,
because the command loads no env file. On the production host use the value from
`web.env.prod` with `127.0.0.1:5432` instead of `db:5432`. In development run the command
in `just dev-shell`, where it is already set, without the `cd`. Give the paths as the web
container sees them.

```bash
cd web
BESEDY_ARCHIVE_ID=YYYYMMDD_HHMMSS npm run archive:register -- \
  --archived-catalog-path /data/text/catalogs/audio_catalog_YYYYMMDD_HHMMSS_loudness_archived.csv \
  --metadata-catalog-path /data/text/catalogs/audio_catalog_YYYYMMDD_HHMMSS.csv \
  --label Besedy
```

Then run the preflight below and sync the catalog. Production syncs when web starts, so
deploy again; in development run `npm run catalog:sync -- --group <source-id>` in
`just dev-shell`.

Registering gives nobody access; the first administrator is created when the
`superadmin_email` address first signs in.

To point the source at other files later, run the same command with `--update` and only the
paths that change; the others stay. Then sync the catalog again. The Catalog page in the
administration shows the paths but does not change them; its name is changed there.

## Membership

A person needs a grant for this source; a grant for another one never counts. Old
invitations without a role, from the former sign-in-only flow, cannot be claimed or
edited: revoke them and invite again.

## Read-only preflight

Run this before binding a deployment to a source. It changes nothing and lists what
needs a decision first, such as people who would lose access or uploads in progress.

```bash
cd web
BESEDY_ARCHIVE_ID=<candidate-source-id> npx tsx scripts/archive-preflight.ts
```

`DATABASE_URL` must be set here too. The output contains accounts and paths; do not
publish it.

## Transcript paths

The pipeline, the host worker and the web app each derive the transcript directory from
their own configuration. Keep `[paths].transcripts_dir` the same on the host and in the
container, or they look in different places.
