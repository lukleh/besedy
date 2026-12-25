# Web Operations

> **Last Updated:** 2026-11-05

Operational reference for deploying, monitoring, and running the Besedy web app.
For security hardening details see `docs/web/security.md`.
For shared repo workflow and justfile commands see `AGENTS.md`.

---

## Environments

| Environment | Web Port | DB Port | Preferred Command | Compose Overlay                                                                  |
| ----------- | -------- | ------- | ----------------- | -------------------------------------------------------------------------------- |
| Development | 3001     | 5433    | `just dev-up`     | `docker-compose.dev.yml` + `mock-oauth` profile                                  |
| Test (E2E)  | 3002     | 5434    | `just test-up`    | `docker-compose.secure.yml` + `mock-oauth`, `mock-rag` profiles                  |
| Production  | 3000     | 5432    | `just prod-up`    | `docker-compose.secure.yml` + `docker-compose.production.yml` + `backup` profile |

All three stacks can run simultaneously -- they use separate ports, volumes, and
container name prefixes (`besedy-development-*`, `besedy-test-*`,
`besedy-production-*`).

Always use the `just` recipes or `scripts/run_web_compose.sh`. The wrapper clears
unrelated shell state, fixes the Compose identity independently from runtime
`APP_ENV`, and validates the fully rendered configuration before Docker can
create, replace, stop, or remove resources.

Env files are copied once from their template and drift as the template changes.
Compose alone decides whether an env file is usable. When Compose rejects one,
the wrapper keeps Compose's error and exit status and adds the env file and
template paths to compare. On `up`, `create`, `run`, `scale` and `watch` it also
warns (via `scripts/check_web_env_keys.sh`) about keys that neither the template,
the mode's Compose files, nor another key of the same file use, which usually
means a key was renamed or removed; the warning never fails a command.
`just env-check <dev|prod|test>` prints Compose's verdict, the template keys the
env file does not set (many are optional), and those unused keys, and exits with
Compose's verdict. It does not say which keys are required: Compose names a
missing required key in its own error. Only key names are compared or printed,
never values, and names come from plain `KEY=value` lines, so unusual dotenv
syntax (`KEY: value`, multi-line quoted values) can make the advisory lists miss
or invent a name.

---

## Development Setup

First run from a fresh clone:

```bash
mkdir -p ~/.config/lukleh/besedy
cp web/.env.dev.example ~/.config/lukleh/besedy/web.env.dev
# edit: AUTH_SECRET, VAPID keys (npx web-push generate-vapid-keys), and the data
# directories (TEXT_DATA_DIR etc. -- the text directory holds catalogs/ and
# transcripts/ written by the catalog CLI)
just dev-up
just dev-migrate   # the dev entrypoint does not migrate
just dev-seed      # superadmin/admin plus pending admissions for mock OAuth users
```

Later runs only need `just dev-up`; run `just dev-migrate` again after pulling
new migrations.

- Web: `http://localhost:3001`, DB: `localhost:5433`
- Uses mock OAuth -- no real Google credentials needed.
- pgAdmin available via `just dev-up-tools` at `http://localhost:5050`.
- Adding a catalog under **Admin -> Catalogs** syncs its CSVs into the
  database. The dev server skips the startup catalog sync, so after a catalog's
  CSVs change (for example after `just catalog add`), open its
  **Catalog Settings** and press **Sync Catalog**.

Useful follow-ups: `just web-check`, `just dev-logs`, `just dev-down`.

The dev web container runs as the invoking user, and the compose wrapper
creates missing dev/test mount directories as that user, so nothing in the
checkout or the XDG state and cache homes becomes root-owned. A checkout used
with an older dev container, which ran as root, may still hold root-owned files
that the dev server can no longer replace. Reclaim only the root-owned entries
once (not the whole state home: production logs there belong to UID 1001), then
rebuild rather than restart: a plain `dev-up` recreates the container but carries
over its old, root-owned `node_modules` volume, while `dev-rebuild` renews it.

```bash
sudo find web ~/.cache/lukleh/besedy/web ~/.local/state/lukleh/besedy/web/logs/dev \
  -user root -exec chown "$(id -u):$(id -g)" {} +
just dev-rebuild
```

### Test / E2E Stack

```bash
just test-up          # starts stack and seeds test DB
just test-reset       # mid-session DB reset
cd web && npm run test:e2e
```

Runs on `http://localhost:3002` against the secure compose overlay.

### LAN / Tailscale Access

Set `AUTH_URL`, `NEXT_PUBLIC_APP_URL`, `AUTH_EXTRA_ORIGINS`, and
`AUTH_DEV_TRUSTED_ORIGINS` to full LAN/Tailscale origins, including the scheme
and port. Set `DEV_EXTRA_ORIGINS` to comma-separated hostnames or IP addresses
without a scheme or port. Service workers require HTTPS, so offline audio
caching does not work over plain HTTP from another device.

---

## Production Deploy

### Architecture

```
User -> Cloudflare Tunnel (TLS) -> localhost:3000 -> besedy-production-web -> Postgres
```

Cloudflare terminates TLS and enforces access policies. The web container reads
catalogs, transcripts, and audio from mounted host paths.

### First Deployment on a New Host

`just prod-deploy` also performs the first deployment; these are the one-time
steps before it. Paths below use the default config home
(`~/.config/lukleh/besedy`). [bootstrap.md](../bootstrap.md) places this
section in the order of a whole new host, GPU backends and ingest included.

1. **Host tools:** Docker Engine with Compose v2 and BuildKit, `just`, `uv`,
   `jq`, `git`, and Node.js 24 with npm. The deploy runs Prisma migrations and
   the web checks on the host, so install the web dependencies once per
   checkout:

   ```bash
   (cd web && npm ci)
   ```

2. **Config files** (all outside the checkout):

   ```bash
   mkdir -p ~/.config/lukleh/besedy
   cp web/.env.prod.example ~/.config/lukleh/besedy/web.env.prod
   cp web/besedy.container.toml.example ~/.config/lukleh/besedy/besedy.container.toml
   chmod 644 ~/.config/lukleh/besedy/besedy.container.toml
   cp jobs-service/.env.prod.example ~/.config/lukleh/besedy/jobs.env.prod
   ```

   Fill in `web.env.prod` per the preflight checklist below, set
   `superadmin_email` in `besedy.container.toml`, and set
   `BESEDY_JOB_SERVICE_SECRET` in `jobs.env.prod` to the web value (the
   production template ships it empty on purpose).
   `prod-build` reads `jobs.env.prod` even for a web-only deploy so a custom
   `BESEDY_JOBS_IMAGE` is honored.

   Every `just jobs-*` and jobs-related `prod-*` recipe runs the jobs stack
   through `scripts/run_jobs_compose.sh <development|test|production>`. Before
   a command that creates or starts containers (`up`, `create`, `run`, `start`,
   `restart`, `scale`), it renders the project and refuses to continue when it
   points at another environment (`down`, `stop`, `logs`, `ps` and `build`
   always run, so a mis-wired stack stays stoppable). The ingest work pool and
   every remaining deployment name must end in `-dev`, `-test` or `-prod`, and
   the jobs API container/project must match the selected environment. The error
   names the variable, its value and the env file to fix. The checked-in Compose
   defaults already satisfy these rules; only an override can fail.

3. **Host directories:** create every data directory named in `web.env.prod`.
   `WEB_LOGS_DIR` must be writable by container UID 1001. Prepare `ARTWORK_DIR`
   and `UPLOADS_DIR` with group `UPLOADS_GID` and mode `2770`, and make
   `BACKUP_DIR` owned by `BACKUP_UID:BACKUP_GID`. Keep the host CLI's
   `[paths].audio_artifacts_dir` outside the checkout: the production build
   refuses a dirty worktree.

4. **Database volume:** `docker volume create besedy_production_postgres`
   (see below).

5. **Deploy and verify:**

   ```bash
   just prod-deploy
   curl -s http://localhost:3000/api/health
   curl -s http://localhost:3000/api/version | jq
   ```

   The [live site check](#live-site-check) at the end of `prod-deploy` fails
   here until the tunnel, the jobs runtime and search are set up and a first
   recording is published. Run `just prod-check` again after that.

   On a fresh host `prod-apply` starts the database, backs up the empty
   database, applies every migration, and then starts web and the scheduled
   backup.

The jobs runtime, recording ingest, and the Cloudflare Tunnel are set up separately
(see [Jobs Production Runtime](#jobs-production-runtime),
[recording-ingest.md](recording-ingest.md), and
[Cloudflare Tunnel](#cloudflare-tunnel)).

### Deploy Preflight Checklist

**Resolved production env file** (`BESEDY_WEB_ENV_PROD` or `~/.config/lukleh/besedy/web.env.prod`):

- [ ] `POSTGRES_PASSWORD`, `MIGRATE_PASSWORD`, `APP_PASSWORD`
- [ ] `DATABASE_URL` using least-privilege app user
- [ ] `AUTH_SECRET`
- [ ] `AUTH_URL` (must match domain and OAuth redirect URI, and use `https://`:
      production accepts only the `__Secure-` session cookie, which is issued
      only for an `https://` `AUTH_URL`)
- [ ] `NEXT_PUBLIC_APP_URL` matches `AUTH_URL`
- [ ] `TEXT_DATA_DIR`, `ARTWORK_DIR`, `SOURCES_DIR`, `UPLOADS_DIR`, `UPLOADS_GID`,
      `CORRECTIONS_DIR`
- [ ] `AUDIO_DIR`, `ORIGINAL_AUDIO_DIR`
      (production refuses to render the Compose configuration if any data
      directory above is unset; there is no fixtures fallback outside dev/test)
- [ ] `BACKUP_DIR` (outside container mounts)
- [ ] `WEB_LOGS_DIR` (persisted web logs on host)
- [ ] `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`

**`besedy.toml`:**

- [ ] `superadmin_email` configured under `[web]`
- [ ] Container data paths set (`/data/text`, `/data/audio`)

**Infrastructure:**

- [ ] Cloudflare Tunnel pointing to `localhost:3000`
- [ ] Google OAuth redirect URI matches `AUTH_URL`
- [ ] External DB volume exists: `docker volume inspect besedy_production_postgres`
- [ ] Production jobs env file exists (`BESEDY_JOBS_ENV_PROD` or `~/.config/lukleh/besedy/jobs.env.prod`); `prod-build` reads it

On a new host, create the production DB volume once before the first deployment:

```bash
docker volume create besedy_production_postgres
```

Production mounts this external volume at `/var/lib/postgresql`, as required by
the PostgreSQL 18 image layout. Because it is external, `just prod-down-clean`
does not delete database data.

Routine `just prod-up` uses `--no-recreate`; DB container replacement belongs
only in an explicit, backed-up maintenance procedure.

### Release Preflight

- [ ] Deploy from a clean checkout of the intended commit
- [ ] Keep `CONFIG_FILE` on an absolute path outside the checkout; the deploy
      preflight requires a regular file readable by the unprivileged web container
- [ ] Record current deployed version: `curl -s https://besedy.org/api/version | jq`
- [ ] `just web-check` on the release candidate
- [ ] `just test-up && just test-rebuild`, then
      `cd web && npm run test:e2e:smoke` for production smoke coverage
- [ ] `just mcp-smoke` for authenticated MCP coverage in its isolated fixture stack
- [ ] For broad or auth-sensitive releases: `cd web && npm run test:e2e`
- [ ] Check whether `web/prisma/migrations/` changed
- [ ] Verify `AUTH_URL` still matches `NEXT_PUBLIC_APP_URL`
- [ ] Verify latest backup exists in `BACKUP_DIR`

### Release Workflow

`prod-build` is the single production web build implementation. Use
`just prod-build --no-cache` to rebuild without cached layers. `prod-rebuild`
does that build and then runs `prod-apply`, including the same image-revision
check, retained backup, migrations and deployment record as `prod-deploy`.
Environment loading, production build validation and version metadata are
shared by these recipes through `scripts/production_web_env.sh`.

**Start the existing production stack (no rebuild):**

```bash
just prod-up
```

**Deploy the current checkout with rebuild, checks, and migrations:**

```bash
just prod-deploy
```

`prod-deploy` builds and checks the new image while the old service is still
running. It then stops `web`, creates and validates an immediate database
backup, applies migrations, and starts the already-built image. The maintenance
window is deliberate: neither old nor new code writes while the schema is
between versions. The daily database dump runs from the host snapshot job, not
from a container, so pause that job around a deployment that could overlap it
(see [Automatic Backups](#automatic-backups)). If backup or migration fails, the
recipe exits with `web` stopped; inspect the error and restore or retry before
starting it again.

The host ingest worker is not part of `prod-deploy`. After a web release,
redeploy it at the same commit so the flows and the web completion callback
agree (it refuses while the ingest pool has active runs and asks before
restarting the worker; see [recording-ingest.md](recording-ingest.md#host-worker)):

```bash
just ingest-worker-deploy "$(curl -s http://localhost:3000/api/version | jq -r .commit)"
```

Production builds retain immutable `besedy-web:<full-commit>` images in addition
to the mutable deployment tag. When a jobs image already exists, they also
snapshot it as `besedy-jobs:<full-commit>`; a coordinated build replaces that
snapshot with the newly built jobs image. A fresh host without a jobs image
prints a warning instead of blocking the web build. On that host, the
coordinated recipe builds and retains the jobs image before downtime; a web-only
release has no coordinated rollback until a jobs image exists. This keeps normal
web-only and coordinated releases rollback-safe without rebuilding from another
checkout. `prod-apply`
reads the web image's source-revision label and refuses to begin downtime unless
it exactly matches the current checkout. The image checks load the same
production web and jobs env files as Compose, so custom `BESEDY_WEB_IMAGE` and
`BESEDY_JOBS_IMAGE` values are checked and retained rather than silently falling
back to the default tags.

Deployment waits for web health before writing the deployment log.
Rollback also waits for web health before restarting jobs. `prod-deploy`,
`prod-deploy-with-jobs` and `prod-rollback` end with the
[live site check](#live-site-check); `prod-rebuild` does not, so run
`just prod-check` after it.

The start is scoped to the `web` service and does not recreate the database
container (which can corrupt indexes). The `prod-migrate` step also grants the
app access to newly migrated tables and re-applies the `audit_log` DELETE
revoke. `just prod-backup` is available separately when an immediate verified
backup is needed outside a deployment.

For a release that changes the web/jobs contract, use
`just prod-deploy-with-jobs`. It builds both images before downtime, checks the
production ingest pool, stops new web/API submissions, and checks the entire
pool again before backup and migration. A queued or active ingest, removal or
correction-index run refuses deployment. If a run races the first check, the
unchanged web and jobs API containers restart without migration. The host
worker is deployed separately at the same revision with
`just ingest-worker-deploy <sha>`.
For a changed host-flow/callback contract, stop the idle host worker before the
coordinated release and redeploy it before accepting new submissions; the image
deployment recipe does not manage the systemd user service.

### Event artwork cutover

The production cutover completed on 2026-09-19. The fixed recording-scoped
files were backed up, reviewed, and imported as three unpublished event
artwork candidates. Candidate/file hashes matched, the publication table
remained empty, and the temporary legacy inventory/import commands were then
retired. The obsolete `poster_status` table was already absent through
migration `20260218100000_drop_poster_status`. The concept was later renamed
from "poster" to "artwork"; see [ADR 0011](../adr/0011-poster-to-artwork-rename.md)
for the schema, storage, and CLI rename and its own migration
(`20260920160000_rename_event_poster_to_artwork`), which ran after this
cutover.

#### ADR 0011 rename cutover

Completed September 2026; see [ADR 0011](../adr/0011-poster-to-artwork-rename.md).

### Retired configuration cutover

`besedy.toml` rejects the retired `[diarization]` and `[analysis]` sections and
`[paths].decoded_audio_dir`, while earlier revisions require both sections, so no
configuration file works with both the old and the new code. One file is shared
by the host CLI, the host ingest worker, and the RAG services; upgrade the file and all of them in one window:

1. `just jobs-prod-check-idle && just jobs-prod-stop`. Once `/admin/ingest`
   shows no running ingest, `systemctl --user stop besedy-ingest-worker`;
   uploads made meanwhile wait in the Prefect queue.
2. Remove the retired sections and key from the host `besedy.toml`.
3. `just prod-deploy`, then `just jobs-prod-rebuild && just jobs-prod-deploy`,
   then `just ingest-worker-deploy <rev>` with the commit production web runs
   (it starts the stopped worker on that revision). The
   [live site check](#live-site-check) at the end of `prod-deploy` fails here,
   because the jobs API is still stopped; run `just prod-check` after step 4.
4. Restart the RAG services from the updated checkout, which they mount.

A runtime left on the other revision fails to load the configuration.

### Event artwork CLI

Use the retained artwork CLI for normal event artwork operations:

```bash
just artwork list --catalog <catalog-id> --event <event-id> --actor <email-or-id> --prod
just artwork create --catalog <catalog-id> --event <event-id> --actor <email-or-id> \
  --square <file> --landscape <file> --label <text> --prod --yes
just artwork publish --catalog <catalog-id> --event <event-id> --actor <email-or-id> \
  --artwork <artwork-id> --prod --yes
just artwork unpublish --catalog <catalog-id> --event <event-id> --actor <email-or-id> --prod --yes
just artwork delete --catalog <catalog-id> --event <event-id> --actor <email-or-id> \
  --artwork <artwork-id> --prod --yes
just artwork optimize --catalog <catalog-id> --prod --yes
```

Each artwork directory holds the stored originals (`square.png|jpg`,
`landscape.png|jpg`) and, beside them, a WebP copy at the same pixel size
(`square.web.webp`, `landscape.web.webp`; quality 85, roughly a seventh of the
PNG size). New uploads get both. The audience pages and offline downloads serve
the required WebP copy; a missing derivative returns 404. The artwork
edit page shows WebP thumbnails and opens the original when enlarged. Before
upgrading an installation with older artwork, run `just artwork optimize` once
per catalog to create every missing WebP derivative. It needs no database access or actor and never touches the
originals. Each copy gets its original's group and permission bits, so it is
readable wherever the original is; if the group cannot be applied the file is
reported as failed instead of being left in place. Finished files are skipped,
and the exit status is non-zero when a file could not be converted.

`ARTWORK_DIR` must belong to the shared `UPLOADS_GID` group and have mode
`2770`. Artwork writes preserve that shared group on descendant directories and
use group-readable files so host-run CLI imports and the web container can read
each other's candidates.

For host-run commands, the CLI rewrites the container database hostname to the
published `DB_PORT` binding from the selected environment file. Production
mutations require the explicit `--yes` confirmation.

To verify that no artwork is currently published:

```sql
SELECT count(*) AS published_artwork
  FROM catalog_event_artwork_publication;
```

The result must be zero when the deployment policy requires every artwork to
remain unpublished.

### Maintenance-run releases

The catalog permissions rework (September 2026) shipped as two migration
steps: the lookup-ownership scoping (`20260916090000_scope_metadata_lookups_to_catalog`,
[ADR 0007](../adr/0007-per-catalog-lookups.md)) and a coordinated web/jobs
maintenance release for the role cutover, followed by a separate destructive
migration (`20260921170000_drop_legacy_access_level`,
[ADR 0005](../adr/0005-catalog-permission-model.md)). The step-by-step runbook
was removed once that rollout finished. Use the same shape for any future
change that cannot be applied additively: deploy it with
`just prod-deploy-with-jobs`, with the idle host worker stopped as described
above, so no old worker runs against the new schema. A migration that drops a column has no reverse
migration, and the previous image alone cannot run against the migrated
schema, so recover with the guarded `prod-rollback` recipe below, which
restores the retained pre-migration backup together with the image.

Each maintenance run creates its own verified pre-migration backup below
`BACKUP_DIR/deploy/`. These backups are deliberately excluded from the rotating
seven daily files and remain until an operator removes them. If a post-migration
verification fails, use the guarded rollback recipe described below; it
preserves the failed-state database, restores that run's backup, and restarts
the retained previous images. Do not attempt an ad-hoc reverse migration.

**Migrations run before the new container starts, and that order matters.** The
new image knows about columns the old schema lacks, and Prisma asks for every
scalar of a model unless a query names a `select`, so starting it first would
leave it serving against a schema it does not match until the restart. Migrating
first has the old container meet the new schema instead, which additive
migrations do not disturb. `prod-migrate` runs from the host against the `db`
container, so it needs nothing from `web`.

A migration that removes or narrows something the running code still uses breaks
that reasoning in the other direction: no ordering saves it, because one of the
two must meet a schema it does not match. Besedy is not a high-availability
deployment, so the answer there is to stop `web`, migrate, and start it again,
rather than to stage the change across two releases.

**Version tracking:** The build keeps `GIT_COMMIT` for deployment diagnostics
and derives `WEB_VERSION` from an allowlist of production web inputs plus the
browser-visible build configuration. Root-only, jobs/Python, web test, and web
documentation commits therefore do not replace the service worker. Dirty web
checkouts are still rejected to keep production builds reproducible.
Both identifiers are visible at `GET /api/version`; the admin sidebar continues
to display the source commit. Update lifecycle telemetry is available under
**Admin → Web Updates** and is retained for 30 days.

**Database baseline:** Fresh databases use standard PostgreSQL 18 and the current
schema baseline. Existing installations must complete the
[baseline cutover](data-and-database.md#current-schema-baseline-cutover) before
switching images: verify and record the baseline, drop unused `vector` with
RESTRICT as superuser, and verify a new backup. The old history is not replayed.

**Required one-time cleanup for hosts with the retired LAN egress control:**

Removing the repository files does not disable a unit or delete firewall rules
previously installed on a host. Follow
[Removing an Earlier Host Installation](egress-control-retirement.md#removing-an-earlier-host-installation)
during a maintenance window. Do not consider the retirement complete until
these checks succeed:

```bash
set -euo pipefail
egress_units=$(systemctl list-unit-files --no-legend 'besedy-egress*')
test -z "$egress_units"
test ! -e /usr/local/bin/iptables-egress.sh
docker_user_rules=$(sudo iptables -S DOCKER-USER)
if grep -Fq besedy-egress <<<"$docker_user_rules"; then
  echo "leftover besedy-egress rules in DOCKER-USER" >&2
  exit 1
fi
if sudo iptables -S BESEDY-EGRESS >/dev/null 2>&1; then
  echo "leftover BESEDY-EGRESS chain" >&2
  exit 1
fi
```

The last check also covers hosts where the unmerged dynamic reconciler was
tested. Run this cleanup once per affected host; it is not part of routine
releases.

**First-deployment extras** (run once, not on every release):

1. Install monitoring cron jobs (see Monitoring section below).
2. Install the container egress policy and create the Besedy networks with
   their `br-bsdy*` bridge names; see
   [Container Egress Isolation](egress-isolation.md#installing-on-a-host).

### Post-Deploy Verification

- [ ] The deploy ended with `Live site check passed` (repeat it with `just prod-check`)
- [ ] `just prod-status` shows healthy services and ends with `Egress check: OK`
- [ ] Site loads at production URL, Google OAuth sign-in works
- [ ] First sign-in with `superadmin_email` gets admin role
- [ ] Catalog upload and audio streaming work
- [ ] `just prod-monitor` (session health -- see below)
- [ ] Backups appearing in `BACKUP_DIR`
- [ ] Daily logs appearing in `WEB_LOGS_DIR`

### Live Site Check

`scripts/check_live_site.sh` finds what the container health check cannot see:
a broken tunnel, a wrong public address, unreadable mounts, a service on another
network. It prints one line per check, runs all of them even after a failure,
exits non-zero if any failed, and changes nothing.

```bash
just prod-check                 # on the production host
just prod-check <commit>        # also: is this commit the one that is live?
bash scripts/check_live_site.sh https://<public host> [commit]   # from any machine
```

- **Public part** (anonymous GET requests to the address in `AUTH_URL`): health
  `ok` in the body with a finished catalog projection, version and commit, the
  sign-in page with its security headers and every static file it refers to, a
  service worker from the same web version, the manifest, `401` from a protected
  API, `404` from an internal route, and the MCP OAuth metadata.
- **Host part** (`prod-check` only, from inside the web container): the playback
  files of the newest published primary recording can be read, the search service
  has a usable index for the catalog, and the jobs API is ready.

It waits up to 90 seconds (`--wait`) for a site that has just started. When it
fails after a deploy, that deploy is finished and nothing was rolled back: fix
the cause, or follow [Rollback](#rollback). It does not sign in, search or play
audio; use the list above for those. `--test-stack` runs it against the local
test stack, as the nightly E2E workflow does.

### Session Health Monitor

After auth/session-affecting deploys:

```bash
just prod-monitor       # last 24h (default)
just prod-monitor 6     # last 6h
```

Checks: login frequency (>3 logins = session issue), client errors, server auth
errors, active/expired session counts, session endpoint health, deployed version.

---

## Rollback

Every production build keeps the web image and the jobs image paired with it
tagged with the release's full source commit, and every maintenance deployment
writes a verified backup under
`BACKUP_DIR/deploy/`. For a coordinated web/jobs rollback, select the previous
known-good commit and the backup created immediately before the failed release:

```bash
previous_commit=<full-40-character-commit>
backup=deploy/besedy_deploy_<failed-commit>_<timestamp>.sql.gz
CONFIRM_PROD_ROLLBACK="$previous_commit:$backup" \
  just prod-rollback "$previous_commit" "$backup"
```

The recipe verifies both retained images and that Prefect is idle, stops all
writers and checks the pool again. If the second check fails, it restarts
only previously running services and stops before backup or restore.
Otherwise it creates another retained backup of the failed state, validates and
restores the selected archive into a fresh database, then starts the exact
previous web/jobs images and re-registers that jobs deployment. Pause the host
daily snapshot job first so its dump does not run during the restore, and check
that no daily run is active or waiting for the snapshot lock. A missing image,
active job, bad archive, or mismatched confirmation stops before the database is
replaced.

For a database-only restore, stop web, the jobs API, and the worker, and pause
the host daily snapshot job first (including a run waiting for the snapshot
lock), then repeat the exact archive path in the confirmation:

```bash
backup=deploy/besedy_deploy_<commit>_<timestamp>.sql.gz
CONFIRM_PROD_RESTORE="$backup" just prod-restore "$backup"
```

An automatic daily dump restores the same way, named by its path in
`BACKUP_DIR`: `backup=besedy_YYYYMMDD_HHMMSS.sql.gz`. The recipe drops and
recreates the database first; loading a dump into the existing one fails.

After either path, verify `just prod-status`, `just jobs-prod-status`, the public
version endpoint, authentication, and the permission backfill queries above.
Remove old `BACKUP_DIR/deploy/` archives and `besedy-web:<commit>` /
`besedy-jobs:<commit>` images only after the release is accepted.

Every build adds a `besedy-web:<commit>` and a `besedy-jobs:<commit>` tag and
nothing removes them. `just prod-prune-images [keep=5]` trims them. It needs the
production `db` container, because it reads `web_deploy_log`, and keeps:

- the tags of the newest `keep` distinct full commits in `web_deploy_log` (the
  rollbacks `prod-rollback` can still reach, so keep at least the release you
  may return to);
- any tag whose image a `:prod` tag points at, so a build that is not logged
  yet survives;
- any tag whose image a container was created from, running or stopped.

It lists the remaining `besedy-web:<40-hex>` and `besedy-jobs:<40-hex>` tags and
asks before removing them. It never touches other repositories (the GPU backend
images `run-pipeline` starts on demand included), volumes or deploy backups. A
rollback to a commit outside the window fails at the image check in
`prod-rollback`. Removing a tag frees disk only when no other tag points at the
same image, which is common for jobs images.

---

## Jobs Production Runtime

The runtime consists of a dedicated production Prefect control plane, one jobs API per web
environment, and a host worker for ingestion, removal and correction indexing.
The production jobs API is immutable and hardened; it has no host configuration,
audio, output or credential mounts. See [docker-container-topology.md](docker-container-topology.md).

### First cutover from the shared scheduler

1. Save the current worker and jobs configurations in protected host
   storage. With the **old release** check `just jobs-prod-check-idle`, stop
   production web submissions and the jobs API, then repeat the old-release
   idle check. Stop the production host worker once the old pool is idle.
   Keep the old scheduler and database for dev/test and historical run lookup.
   Old flow IDs stay in that database. The new production API shows new runs.
2. Create `jobs.env.prefect-prod` from its example outside the checkout with
   mode 0600. Generate independent random database and scheduler passwords.
   Copy the full scheduler credential to `jobs.env.prod` and the production
   host worker's env. Set its API URL to `http://127.0.0.1:4201/api`. For an
   enabled post-ingest hook, approve the **entire** command with
   `BESEDY_INGEST_POST_COMMAND_TEMPLATE` after inspecting its executable and
   arguments. Use a separate worker env for development.
3. From the new release run `just prefect-prod-up`. Recreate ColBERT with
   `just colbert-up` from the updated ColBERT checkout to attach its
   production network. Start and register production jobs as described below.
   Install the updated systemd worker unit, reload the user manager and deploy
   the worker revision. Apply the production web build.
4. Confirm the production pool requires credentials, its worker is online,
   the public hostname answers 404 for an internal callback
   ([security.md](security.md#internal-service-routes)), and a fixture ingest
   finishes with a local callback. Check search, normal uploads and web memory under
   representative load (`WEB_MEMORY_LIMIT` defaults to 1 GiB).
5. To roll back, quiesce the **new** pool first using the new release's idle
   check before and after stopping submissions. Restore the saved configuration
   and previous release, worker unit and network attachments.
   Preserve both database volumes. Jobs queued on one scheduler cannot be
   resumed on the other.

### Deploy order

1. Set `BESEDY_JOB_SERVICE_SECRET` in `jobs.env.prod` to the production web
   value. Web must call `http://besedy-prod-jobs-api:8390`; the shared `jobs-api`
   service alias and another environment's container are rejected by the web
   wrapper. `besedy-jobs-api` is a development-only alias.
2. Start the control plane and API:

   ```bash
   just prefect-prod-up
   just jobs-prod-up
   just jobs-prod-deploy
   ```

   The first command uses `jobs-service/.env.prefect-prod.example` copied to the
   resolved Prefect env path. The jobs image uses locked dependencies, refuses
   a dirty source checkout, and records its source commit/build time in OCI
   labels. Startup uses the built image and removes obsolete jobs containers.
3. Registering deployments creates the `besedy-ingest-prod` pool and its
   `ingest-prod`, `ingest-remove-prod` and `correction-index-prod` deployments.
   They share `PREFECT_INGEST_CONCURRENCY_LIMIT` (default 1). Development/test
   have their own pool and deployment names.
4. Install or redeploy the host worker at the same web revision using
   `just ingest-worker-deploy <sha>`; follow [recording-ingest.md](recording-ingest.md#host-worker).

### Retiring the report-generation runtime

Before the removal release:

1. In the Prefect UI, finish or explicitly cancel every queued/active run on the
   old `besedy-deep-search-<env>` pools. The surviving jobs API intentionally
   cannot inspect or cancel those retired job kinds.
2. Stop each existing dedicated worker, for example
   `docker stop besedy-prod-prefect-worker` for production (dev/test use their
   own `besedy-dev-prefect-worker` / `besedy-test-prefect-worker` containers).
   This is distinct from the host ingest worker, which remains required.
3. Check the remaining ingest pool with `just jobs-prod-check-idle`. Deploy
   web and the jobs API using the coordinated recipe, then redeploy the host
   worker at the same revision.
4. Startup uses `--remove-orphans` to remove the stopped dedicated worker from
   each jobs project. In Prefect, remove the retired `deep_search_flow/deep-search-<env>`
   deployments and their old pools only after their runs have finished/cancelled.
   Keep the shared control plane, its external database volume and the
   `besedy-ingest-<env>` pools with all three remaining deployments.

Historical Prefect run records and old output directories are not deleted by
this rollout. Archive any desired results separately; remove those directories
only after the operator has confirmed they are no longer needed.

Remove obsolete provider/profile/output/auth settings from the operator's jobs
env files after upgrading them from the source examples. No operator secret or
old artifact is edited automatically. Do not use the removed credential-overlay
recipes. Rolling the application back to a pre-removal revision does not restore
that retired worker through the new runtime definitions; restoration of the old
feature would require its old runtime definitions as well.

### Prefect version and state

The server image default in `jobs-service/docker-compose.prefect.yml` must
match the `prefect==` pin installed from `uv.lock`. Leave `PREFECT_IMAGE` unset
unless intentionally selecting another version. `just prefect-prod-up` and
`just prefect-prod-status` check the rendered version of the production
scheduler; the latter also checks the running server. `just prefect-up` and
`just prefect-status` do the same for the development/test scheduler.
`BESEDY_ALLOW_PREFECT_VERSION_DRIFT=1` permits an intentional mismatch with a
warning.

Production has its own control plane. Before upgrading it, verify with
`just jobs-prod-check-idle` that the production ingest pool is idle and stop
the production host worker. Stop the old server with `just prefect-prod-down`
and start the new version with `just prefect-prod-up`; the one-shot
database-upgrade service migrates its database first. Upgrade/redeploy the
production API image and host worker to the matching client version. The
development/test scheduler is upgraded the same way with `just prefect-down`
and `just prefect-up` once its own pools are idle and their workers stopped.

Keep both external Prefect database volumes. Besedy stores logical intake and
publication state in its web database, but losing Prefect state also loses
queued executions and attempt history. Recreating deployments does not replay
those runs: reconcile affected intakes/publications through their documented
recovery paths before accepting new work. Do not erase the control-plane volume
as an ordinary recovery step.

### Verification

```bash
just prod-check
docker exec besedy-production-web wget -qO- http://besedy-prod-jobs-api:8390/health
docker inspect besedy-prod-jobs-api \
  --format 'user={{.Config.User}} readonly={{.HostConfig.ReadonlyRootfs}} caps={{json .HostConfig.CapDrop}}'
systemctl --user status besedy-ingest-worker
```

Check the Prefect UI for a healthy worker on `besedy-ingest-prod`, then upload
a short recording and verify its completed intake and playable recording.
A service-secret mismatch breaks web submission or host callbacks; compare the
web, jobs API and host-worker environment files for the same environment.

---

## Recording Ingest (Host Worker)

Admin uploads on `/admin/ingest` are processed by a Prefect worker running on
the host (not in the hardened jobs containers). Full runbook:
[recording-ingest.md](recording-ingest.md).

Deploy additions on top of the jobs runtime steps above:

1. Web env file: set `UPLOADS_DIR` and `UPLOADS_GID`, prepare that directory as
   the shared group with mode `2770`, add the worker user to the group, and add
   `<host uploads dir>=/data/uploads` to `BESEDY_PATH_MAPPINGS`; host
   `besedy.toml`: set `[paths].uploads_dir` to the same host directory.
2. `just prod-deploy` (includes the `recording_intake` migration) and
   `just jobs-prod-rebuild && just jobs-prod-deploy` (registers the
   `besedy-ingest-prod` pool and `ingest_recording_flow/ingest-prod`).
3. Set up the host worker as described in
   [recording-ingest.md](recording-ingest.md#host-worker):
   `~/.config/lukleh/besedy/ingest-worker.env` filled in
   (`BESEDY_INTERNAL_BASE_URL=http://127.0.0.1:3000`, the production
   `BESEDY_JOB_SERVICE_SECRET`, `PREFECT_INGEST_WORK_POOL=besedy-ingest-prod`),
   `just ingest-worker-deploy <sha>` to create its checkout
   `~/worktrees/besedy/prod-ingest`, then the unit from
   `jobs-service/host-worker/besedy-ingest-worker.service` and the same deploy
   again to start it. Redeploy the worker at the same revision whenever
   production web is deployed.
4. Verify: `systemctl --user status besedy-ingest-worker`, the pool shows a
   healthy worker in the Prefect UI, then upload a short recording and watch it
   reach `SUCCEEDED` with a hash link.

Transcript correction ([ADR 0006](../adr/0006-transcript-correction.md)) adds
one more shared directory and one more deployment on the same worker:

1. Web env file: set `CORRECTIONS_DIR` to a host directory prepared like
   `UPLOADS_DIR` (group `UPLOADS_GID`, mode `2770`); it must not sit inside
   `TEXT_DATA_DIR`, which the container mounts read-only. Container toml:
   `corrections_dir = "/data/corrections"`. Host `besedy.toml`: set
   `[paths].corrections_dir` to the same host directory, because the worker's
   index sync reads published transcripts from it — but only **after** the
   host checkout the worker runs from (`~/worktrees/besedy/prod-ingest`)
   contains this code. `PathsConfig`
   rejects unknown keys, so adding the key to a host toml read by an older
   checkout stops every CLI command and flow run there from loading the
   configuration.
2. `just prod-deploy` (includes the correction migrations) and
   `just jobs-prod-rebuild && just jobs-prod-deploy` (registers
   `sync_correction_index_flow/correction-index-prod` on the ingest pool), then
   `just ingest-worker-deploy <sha>` so the host worker runs the new flow.
3. Verify: publish a corrected transcript and watch its publication go from
   `ACTIVATING` to `SUCCEEDED` once the flow run in the Prefect UI completes.

Cloudflare limits proxied request bodies to 100 MB; uploads are chunked at
`INGEST_CHUNK_BYTES` (default 50 MB) so do not raise that above the limit.

---

## Cloudflare Tunnel

### What It Does

Routes `public hostname -> Cloudflare Tunnel -> localhost:3000 -> besedy-production-web`.
The web service stays bound to localhost. Cloudflare handles public TLS.

### Bootstrap (condensed)

1. `cloudflared tunnel login` and `cloudflared tunnel create besedy-tunnel`.
2. Copy credentials to `/etc/cloudflared/` (`cert.pem`, `<TUNNEL_ID>.json`).
3. Write `/etc/cloudflared/config.yml` with ingress rules pointing hostnames to `http://localhost:3000` and a catch-all `http_status:404`.
4. `cloudflared tunnel route dns besedy-tunnel <hostname>`.
5. `sudo cloudflared --config /etc/cloudflared/config.yml service install && sudo systemctl enable --now cloudflared`.
6. Set `AUTH_URL` and `NEXT_PUBLIC_APP_URL` to match the tunnel hostname, then deploy.

### Service Management

```bash
sudo systemctl status cloudflared
sudo systemctl restart cloudflared
sudo journalctl -u cloudflared -f
```

### Common Failures

**Tunnel not connecting:**

- Validate `/etc/cloudflared/config.yml` and credentials file path.
- Inspect `journalctl -u cloudflared`.

**502 / origin unavailable:**

- Confirm the web container is healthy (`just prod-status`).
- Confirm ingress points to `http://localhost:3000`.

**Auth callback mismatch / DNS mismatch:**

- `AUTH_URL` and `NEXT_PUBLIC_APP_URL` must exactly match the public hostname.
- Rebuild or restart the web container after correcting the env file.

---

## Monitoring & Alerts

All monitoring scripts live in `web/scripts/`, except
`scripts/check_live_site.sh`. Host backup setup assets live in
`web/setup/backup/`.

### Script Inventory

| Script                        | Schedule          | Alerts When                                                           | Logger Tag             |
| ----------------------------- | ----------------- | --------------------------------------------------------------------- | ---------------------- |
| `mcp-usage-retention.sh`      | Daily 05:50       | Failure; otherwise rolls up and prunes raw MCP telemetry              | `besedy-mcp-retention` |
| `audit-check.sh`              | Daily 06:00       | Failed logins or access denials exceed thresholds; admin role changes | `besedy-audit`         |
| `weekly-report.sh`            | Weekly Sun 06:30  | Every run (full 7-day activity summary)                               | `besedy-weekly`        |
| `backup-health-check.sh`      | Daily 06:45       | Any backup health check fails                                         | `besedy-backup`        |
| `host-backup-health-check.sh` | Daily 07:05       | Snapshot coverage fails; separate warning when remote sync trends slow | `besedy-host-backup`   |
| `security-update-check.sh`    | Monthly 1st 07:00 | Every run (subject varies by findings)                                | `besedy-security`      |
| `check_live_site.sh`          | Every 15 minutes  | Any [live site check](#live-site-check) fails                         | `besedy-site`          |

All scripts require Docker access, `jq`, production compose files, and the
resolved production env file via `scripts/resolve_web_env_file.sh production`.
Reporting and alert scripts additionally require `sendmail`; scheduled commands
use `logger` for syslog tagging. Database-backed scripts fail closed and alert
instead of reporting zero values when the container or a query is unavailable.

### Alert Mechanisms

- **Email:** Scripts use `sendmail` (typically backed by `msmtp`). Each script
  has `ALERT_EMAIL` or `REPORT_EMAIL` env vars. Subject lines are prefixed
  `[Besedy]`.
- **Syslog/journald:** All scripts pipe output through `logger -t <tag>`.
- **Exit codes:** `backup-health-check.sh`, `check_live_site.sh` and
  `weekly-report.sh` exit non-zero on failure, suitable for cron failure alerting. `host-backup-health-check.sh`
  exits 1 on a coverage failure and 3 when only a trend warning fired.

### Script Details

**`audit-check.sh`** -- Queries `audit_log` and `users` for the last 24h.
Checks `LOGIN_FAILED` count (threshold default 5), `ACCESS_DENIED` count
(threshold default 10), superadmin count, admin role changes. Emails only on
anomalies.

**`mcp-usage-retention.sh`** -- Aggregates raw MCP invocations older than 180
days into privacy-safe daily rows and deletes the raw rows in the same database
transaction. It also deletes daily aggregates older than 400 days. Set
`MCP_RAW_RETENTION_DAYS` to change the raw retention window and
`MCP_ROLLUP_RETENTION_DAYS` to change aggregate retention; aggregate retention
must be at least 366 days so 12-month reports remain complete.

**`weekly-report.sh`** -- Broad operator summary for the last seven days:
logins, active users, audio activity, MCP tool calls by tool/user/OAuth client,
admin actions, security events, local DB dump health, and combined host snapshot
coverage across the generic project snapshot root plus the Besedy-specific extra
snapshot root. Calls
`backup-health-check.sh` and `host-backup-health-check.sh` internally
(suppressed email) to embed backup status, plus the read-only
`backup-growth-report.sh` (top-level directories of the project snapshot that
grew most by file count over the retained dailies) and `worktree-report.sh`
(linked git worktrees and which ones look safe to remove); each helper is cut
off after `HELPER_REPORT_TIMEOUT_SECONDS` (default 600) so a cold snapshot
filesystem cannot stall the report. Sends every run when `REPORT_EMAIL` is set.
Deployment ages come only from `web_deploy_log`; missing records have an unknown
age, and a missing table fails the report instead of approximating dates from Git.

**`backup-health-check.sh`** -- Verifies: backup dir exists, latest
`besedy_YYYYMMDD_HHMMSS.sql.gz` exists and is fresh (default `MAX_AGE_HOURS=30`),
gzip size above minimum, gzip integrity valid, decompressed SQL above minimum and
contains expected marker, backup container running. Emails only on failure.

**`host-backup-health-check.sh`** -- Verifies the latest snapshots under the
generic `rsnapshot` root and the Besedy-specific `rsnapshot_besedy_extra` root
are fresh, contain the required paths, and have recent successful remote syncs.
Also verifies that the extra snapshot includes the DB dump directory with at
least one `besedy_YYYYMMDD_HHMMSS.sql.gz` file. Emails only on failure.
It also watches the remote sync trend in the same logs and sends a separate
`Host backup trend WARNING` email when the latest successful sync took longer
than `REMOTE_SYNC_MAX_DURATION_MINUTES` (default 120) or its synced file count
grew more than `REMOTE_SYNC_MAX_GROWTH_PERCENT` (default 25) against the last
successful sync at least `REMOTE_SYNC_GROWTH_WINDOW_DAYS` (default 7) earlier.
Those are the signs that preceded the September 2026 remote sync overruns.
Both checks read the newest rotated snapshot-runner log, time a retried sync from
its first attempt, and ignore `RSYNC_DRY_RUN` runs (which also log a success
line without copying anything). A slow sync stays slow for days, so the
warning email is repeated only when the set of warning kinds changes or
`REMOTE_SYNC_WARNING_REPEAT_HOURS` (default 168) have passed since the last
one; the exit code and syslog line fire every run. The last email is recorded
in `HOST_BACKUP_STATE_FILE` (default
`~/.local/state/lukleh/besedy/host-backup-trend.state`) and forgotten once the
check is healthy again.

**`backup-growth-report.sh`** and **`worktree-report.sh`** -- On-demand,
read-only helpers (also embedded in the weekly report). The growth report
compares per-directory file counts between the oldest and newest daily project
snapshot; hard-linked files count under every directory that holds one, as
`rsync -H` syncs them. The worktree report lists every linked worktree of the
git repos in the directory that holds the main checkout and marks it `REMOVABLE` only when it is clean,
unlocked, idle for `WORKTREE_MIN_IDLE_DAYS` (default 3), holds no gitignored
files beyond regenerable build/dependency trees (`git worktree remove` deletes
ignored files without `--force`), has no detached-HEAD commits missing from
every branch (a checked-out branch survives removal, so its unpushed commits
are not a reason to keep the worktree), and is not used by a Docker container
(compose working dir or bind mount) or a running process. The git and docker
checks fail closed: if git or `docker ps` cannot answer, the worktree is kept.
The process check can only see processes of the invoking user unless run as
root; run from a terminal, it says how many it skipped. A removable branch
worktree whose branch has commits on no remote branch (typically squash-merged
with the remote branch deleted) is annotated with that count, since after
removal the local branch is their only copy. It prints
`git worktree remove` commands but never runs them.

**`check_live_site.sh`** -- The [live site check](#live-site-check) with
`--host`. It mails the full list of checks on every failed run, so an outage
repeats the email until it is fixed; a run that falls into a deploy reports the
maintenance window. A host that is down cannot report itself: to notice that
too, schedule the public part on another machine.

**`security-update-check.sh`** -- Runs `npm audit` and Trivy CVE scan against
the production image, checks base-image freshness (default
`BASE_IMAGE_MAX_AGE_DAYS=30`). Requires `jq`. Emails every run with
action-needed or all-clear subject.

> **Prerequisite — `ops.env`.** `backup-health-check.sh`,
> `host-backup-health-check.sh`, and `weekly-report.sh` read their filesystem
> paths (`BACKUP_DIR`, `PROJECT_SNAPSHOT_ROOT`, `EXTRA_SNAPSHOT_ROOT`,
> `PROJECT_LOG_FILE`, `EXTRA_LOG_FILE`) from an ops env file and **exit with an
> error if any is unset**. Copy `web/setup/backup/ops.env.example` to
> `~/.config/lukleh/besedy/ops.env` (or point `BESEDY_OPS_ENV` at it) and fill in
> the real paths before scheduling the cron jobs below.

### Host Crontab Form

```cron
50 5 * * *   ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/mcp-usage-retention.sh                     2>&1 | logger -t besedy-mcp-retention
0 6 * * *   ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/audit-check.sh          2>&1 | logger -t besedy-audit
30 6 * * 0  REPORT_EMAIL="..." BESEDY_COMPOSE_DIR=".../web" .../web/scripts/weekly-report.sh         2>&1 | logger -t besedy-weekly
45 6 * * *  ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/backup-health-check.sh   2>&1 | logger -t besedy-backup
5 7 * * *   ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/host-backup-health-check.sh 2>&1 | logger -t besedy-host-backup
0 7 1 * *   REPORT_EMAIL="..." BESEDY_COMPOSE_DIR=".../web" .../web/scripts/security-update-check.sh 2>&1 | logger -t besedy-security
*/15 * * * * ALERT_EMAIL="..." .../scripts/check_live_site.sh --host 2>&1 | logger -t besedy-site
```

### Manual Runs

Set `ALERT_EMAIL=""` or `REPORT_EMAIL=""` and `BESEDY_COMPOSE_DIR` to run any
script without sending email. Output goes to stdout.

---

## Backups

### Automatic Backups

The `backup` Compose service creates one `besedy_YYYYMMDD_HHMMSS.sql.gz` file
per invocation and retains the newest seven automatic dump files. The host's
daily extra snapshot job invokes it before snapshotting and syncing, rather
than relying on a container sleep loop. Files land in the host path configured
by `BACKUP_DIR`; dump filenames use UTC timestamps. Install the daily hooks and
NAS verification settings in [the backup setup instructions](../../web/setup/backup/README.md#daily-database-backup).
Maintenance deployments additionally create
`deploy/besedy_deploy_<commit>_<timestamp>.sql.gz`. The daily rotation does not
touch that subdirectory; deployment backups are removed only by an operator
after the rollback window closes.

Host-side rsnapshot coverage is intentionally split:

- **Generic project root:** `<backup root>/rsnapshot`
  - backs up the operator's project directory: the checkout and the data,
    artwork and source directories, which `PROJECT_REQUIRED_PATHS` in the ops
    env file lists for the health check
- **Besedy extra root:** `<backup root>/rsnapshot_besedy_extra`
  - backs up non-project Besedy paths via [web/setup/backup/besedy-extra.paths.example](../../web/setup/backup/besedy-extra.paths.example) (copy to the gitignored `besedy-extra.paths`)
  - includes `audio/besedy_audio`, `audio/original`, `state/db_dumps`, `config/lukleh_besedy`, and `state/web_logs`

Both roots are synced off-host by [the versioned snapshot runner](../../web/scripts/rsnapshot-backup.sh).
Give each root a private profile based on
[snapshot.env.example](../../web/setup/backup/snapshot.env.example), and keep real
host paths, NAS destinations, credentials, and recipients outside the repository.

Example host crontab entries for the Besedy extra snapshot root:

```cron
0 15 * * * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh daily
10 15 * * 0 SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh weekly
20 15 1 * * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh monthly
30 15 1 1 * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh yearly
```

The runs share one lock, so each waits for the earlier ones instead of
overlapping. A run that is still waiting after 12 hours sends an alert and exits
nonzero; see [the backup setup instructions](../../web/setup/backup/README.md#daily-database-backup).

### Backup Verification

`backup-health-check.sh` (daily at 06:45) validates freshness, file integrity,
minimum sizes, and SQL content markers. The backup service is one-shot;
it need not have a running container. Failures trigger an alert email.

`host-backup-health-check.sh` (daily at 07:05) validates Besedy coverage across
both rsnapshot roots, including the extra non-project paths and recent remote
sync success, and warns early when the remote sync gets slow or the synced file
count jumps. It also retrieves the NAS dump recorded by the daily job, verifies
its checksum and gzip integrity, and fails if its recovery point is over 24 hours
old. The daily job alerts immediately when dump creation or NAS verification fails.

### Restore Procedure

Use a retained deployment archive, or an automatic daily dump
(`backup=besedy_YYYYMMDD_HHMMSS.sql.gz`), and the guarded restore recipe. It requires
the web service, jobs API, and worker to already be stopped, verifies the gzip
archive before replacing the database, and requires an exact confirmation:

```bash
backup=deploy/besedy_deploy_<commit>_<timestamp>.sql.gz
CONFIRM_PROD_RESTORE="$backup" just prod-restore "$backup"
```

Start the intended image versions only after the restore succeeds. For a full
coordinated rollback, prefer `just prod-rollback` as described in the Rollback
section. Then verify service status and the public version endpoint.

CI backs up and restores the test stack with these same recipes
(`web/scripts/backup-restore-check.sh`). To try one production dump without
touching production, restore it into a disposable database with
`bash web/scripts/db-backup-restore-test.sh <dump>.sql.gz`.

---

## Troubleshooting

**Migration fails:**
Check `MIGRATE_PASSWORD` matches between env file and DB. Ensure DB container is
healthy via `just prod-status`.

**Baseline adoption fails:**
Stop the deployment and investigate the reported migration or structural drift.
Do not replay the baseline over existing tables or mark it applied without the
read-only verification. Keep the verified pre-cutover backup and prior image
until the new backup has passed restoration testing.

**OAuth callback error (index corruption):**
If OAuth fails with `P2025` after unclean DB container shutdown, rebuild indexes:
`docker exec besedy-production-db psql -U besedy -d besedy -c "REINDEX DATABASE besedy;"`,
then `just prod-restart`. Prevention: always scope `docker compose up` to specific
services; never run unscoped `docker compose up -d` in production.

**OAuth callback error (config):**
Verify `AUTH_URL` matches domain exactly (including www). Check callback URLs in
Google Cloud Console.

**Audio not playing:**
Verify `AUDIO_DIR` path, mount permissions (container UID 1001), and that files
are under the mounted path.

**Logs:**
`just prod-logs` for web/db container logs. `sudo journalctl -u cloudflared -f`
for tunnel logs. `tail -F "${WEB_LOGS_DIR}/web-$(date +%F).log"` for persisted
daily web logs.
