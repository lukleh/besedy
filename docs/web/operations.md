# Web Operations

Runbooks for the web app and its jobs. `just --list` shows every recipe, and the comments
in the `Justfile` and the env templates explain the details. See also
[security.md](security.md) and, for a whole new host, [bootstrap.md](../bootstrap.md).

Always use the `just` recipes or `scripts/run_web_compose.sh` and
`scripts/run_jobs_compose.sh`, never plain `docker compose`: the wrappers refuse a
configuration that would mix two environments. Development (port 3001), test (3002) and
production (3000) can run at the same time.

## Development Setup

Development shows a catalog of your own, made with the
[pipeline](../../README.md#basic-workflow). To look at the app without one, use the
[test stack](../../web/README.md#try-it-with-test-data).

First run from a fresh clone:

```bash
mkdir -p ~/.config/lukleh/besedy
cp web/.env.dev.example ~/.config/lukleh/besedy/web.env.dev
# edit AUTH_SECRET, the VAPID keys, the data directories and BESEDY_ARCHIVE_ID
just dev-up
just dev-migrate   # development does not migrate by itself
```

Then [register the source](single-archive.md#registering-a-source-on-a-new-database) and
sync it, both inside `just dev-shell`. After that create the test users for the mock
sign-in, which needs no Google account:

```bash
just dev-seed
```

Run `just dev-migrate` again after pulling new migrations. After the catalog's CSV files
change, press **Sync catalog** on the Catalog page in the administration, because development skips the sync
at start.

For a phone or another computer on the LAN or tailnet, set the origin variables in the
env file. Offline audio still needs HTTPS there, because service workers do.

If an older checkout has files owned by root, from the time when the dev container ran as
root, give them back once and rebuild. Do not include the whole state directory: the
production logs there belong to UID 1001.

```bash
sudo find web ~/.cache/lukleh/besedy/web ~/.local/state/lukleh/besedy/web/logs/dev \
  -user root -exec chown "$(id -u):$(id -g)" {} +
just dev-rebuild
```

### Test / E2E Stack

`just test-up` starts and seeds it, `just test-reset` resets its database, and
`npm run test:e2e` in `web/` runs the tests. See [web/TESTING.md](../../web/TESTING.md).

## Production Deploy

A Cloudflare Tunnel terminates TLS and forwards to `localhost:3000`, the only address on
which the web container listens.

### First Deployment on a New Host

1. **Host tools:** Docker Engine with Compose v2 and BuildKit, `just`, `uv`, `jq`, `git`
   and Node.js 24 with npm. Install the web dependencies in every checkout you deploy
   from, because the deploy runs checks and migrations on the host:

   ```bash
   (cd web && npm ci)
   ```

2. **Config files**, all outside the checkout:

   ```bash
   mkdir -p ~/.config/lukleh/besedy
   cp web/.env.prod.example ~/.config/lukleh/besedy/web.env.prod
   cp web/besedy.container.toml.example ~/.config/lukleh/besedy/besedy.container.toml
   chmod 644 ~/.config/lukleh/besedy/besedy.container.toml
   cp jobs-service/.env.prod.example ~/.config/lukleh/besedy/jobs.env.prod
   ```

   Fill in `web.env.prod`, set `superadmin_email` in `besedy.container.toml`, and give
   `jobs.env.prod` the same `BESEDY_JOB_SERVICE_SECRET` as web.

3. **Host directories:** create every directory named in `web.env.prod`.
   `WEB_LOGS_DIR` must be writable by UID 1001. `ARTWORK_DIR`, `UPLOADS_DIR` and
   `CORRECTIONS_DIR` need the group `UPLOADS_GID` and mode `2770`. `BACKUP_DIR` belongs
   to `BACKUP_UID:BACKUP_GID`. Keep pipeline output outside the checkout, because a
   build refuses a dirty one.

4. **Database volume:** `docker volume create besedy_production_postgres`. It is external
   on purpose, so that no recipe can delete the data.

5. **Deploy:** `just prod-deploy`. On a new database web cannot become healthy yet,
   because its catalog is missing. Once the migrations have run,
   [register the source](single-archive.md#registering-a-source-on-a-new-database) and
   deploy again. The [live site check](#live-site-check) at the end fails until the tunnel,
   the jobs and search work and a first recording is published; run `just prod-check`
   again then.

6. Set up the [tunnel](#cloudflare-tunnel), the [jobs](#jobs-production-runtime), the
   [ingest worker](recording-ingest.md), the [monitoring](#monitoring--alerts) and the
   [egress policy](egress-isolation.md#installing-on-a-host).

### Deploy Preflight Checklist

`just env-check prod` compares the env file with its template. It cannot check these:

- [ ] `AUTH_URL` is an `https://` address, equals `NEXT_PUBLIC_APP_URL`, and matches the
      redirect URI at Google. Over plain `http://` every sign-in ends signed out without
      an error, because the session cookie is a `__Secure-` one.
- [ ] `DATABASE_URL` uses the app user, not the superuser.
- [ ] `BACKUP_DIR` is outside every directory mounted into a container.
- [ ] The release commit is checked out and clean, and `just web-check` passes.
- [ ] The smoke tests pass on it: `just test-up && just test-rebuild`,
      `npm run test:e2e:smoke` in `web/`, and `just mcp-smoke`. For broad or sign-in
      changes run the whole `npm run test:e2e`.
- [ ] A recent backup exists, and the host's daily snapshot job is paused if it could
      overlap the deployment.
- [ ] If the `prefect==` pin in `pyproject.toml` differs from the live release, follow
      [Prefect upgrades and state](#prefect-upgrades-and-state). `just prod-deploy` leaves
      the Prefect server and the jobs API on the old version, and no deploy check notices.
- [ ] For a database older than November 2026, the
      [baseline cutover](data-and-database.md#current-schema-baseline-cutover) is done.

### Release Workflow

```bash
just prod-deploy             # web only
just prod-deploy-with-jobs   # the web/jobs contract changed
```

The site is down between the backup and the start of the new version. That is deliberate:
neither version may write while the schema is between the two, and Besedy does not need
to be always available. If the backup or a migration fails, web stays stopped; look at
the error and restore or retry before starting it.

Then deploy the ingest worker at the same commit:

```bash
just ingest-worker-deploy "$(curl -s http://localhost:3000/api/version | jq -r .commit)"
```

If the contract between web and the worker's flows changed, stop the idle worker before
the release and deploy it before anyone uploads again.

Rules for changes and maintenance:

- A migration that removes or narrows something the running code uses needs
  `prod-deploy-with-jobs` with the idle worker stopped. It has no way back except
  [Rollback](#rollback), which restores the backup and the old images together. Do not
  write an ad-hoc reverse migration.
- When a change removes a key from `besedy.toml` or adds one, update the host CLI, the
  worker and the RAG services in the same window, because they share the file and refuse
  unknown keys.
- Do not recreate the database container in a routine deployment; an unclean stop can
  corrupt indexes. Replace it only in planned maintenance with a backup.

### Post-Deploy Verification

- [ ] The deploy ended with `Live site check passed`
- [ ] `just prod-status` shows healthy services and `Egress check: OK`
- [ ] Google sign-in, search and playback work
- [ ] After changes to sign-in: `just prod-monitor`. More than three logins of one person
      a day point to a session problem.

### Live Site Check

`just prod-check` finds what the container's health check cannot see, such as a broken
tunnel, a wrong public address or unreadable mounts. It changes nothing. When it fails
after a deploy, the deploy is finished and nothing was rolled back: fix the cause, or
follow [Rollback](#rollback). It does not sign in, search or play audio.

### Event artwork CLI

`just artwork --help` lists the commands. Once per catalog, an installation with artwork
from before the WebP copies needs `just artwork optimize --catalog <id> --prod --yes`;
without the copy, the audience pages show no image.

## Rollback

Every build keeps its web and jobs images under the commit's name, and every deployment
keeps a backup in `BACKUP_DIR/deploy/`. Pause the host's daily snapshot job first, and
check that no run of it is active or waiting for its lock.

A rollback leaves the Prefect server as it is. If the failed release upgraded it, first do
steps 1 to 3 of
[Going back to the previous Prefect version](#going-back-to-the-previous-prefect-version).

To go back to an earlier release, choose its commit and the backup made just before the
failed one:

```bash
previous_commit=<full-40-character-commit>
backup=deploy/besedy_deploy_<failed-commit>_<timestamp>.sql.gz
CONFIRM_PROD_ROLLBACK="$previous_commit:$backup" \
  just prod-rollback "$previous_commit" "$backup"
```

Everything written after that backup is lost from production. The recipe first saves the
current state as another dump in `deploy/`, and a repeated deploy adds one too, all named
after the checked-out commit. Take the first dump made after the previous release last ran;
later ones may already have the failed release's schema.

A rollback does not touch the ingest worker, so deploy it next:
`just ingest-worker-deploy "$previous_commit"`.

The `:prod` image tags still point to the failed release. Until the next deploy, do not run
a recipe that creates containers from them, such as `just jobs-prod-start`,
`just jobs-prod-deploy`, or `just prod-up` after `just prod-down`. Make that deploy
`just prod-deploy-with-jobs`: a web-only one would keep the failed jobs image under the new
commit's name.

To restore only the database and keep the current release, stop everything that writes and
save the current state first; whatever was written after the chosen dump is lost. Do not
stop with `just prod-down`: the restore needs the running database.

```bash
just _prod-quiesce   # stops web and the jobs API, only when no job is running
systemctl --user stop besedy-ingest-worker
just prod-backup
```

A daily dump works too, as `backup=besedy_YYYYMMDD_HHMMSS.sql.gz`:

```bash
backup=deploy/besedy_deploy_<commit>_<timestamp>.sql.gz
CONFIRM_PROD_RESTORE="$backup" just prod-restore "$backup"
```

A dump from before the [current-schema baseline](data-and-database.md#current-schema-baseline-cutover)
cannot be restored this way: it needs a pgvector image and the baseline cutover.

The restore starts nothing. If the dump is older than the last migration of the stopped
release, run `just prod-migrate` from that release's checkout; otherwise its code runs on
an old schema. Then start the same containers again. Do not use `just prod-up` here: it
also starts a backup, which can push out the oldest daily dump.

```bash
just prod-restart
bash scripts/run_jobs_compose.sh production start jobs-api
systemctl --user start besedy-ingest-worker
```

To run another release than the stopped one, use `just prod-rollback` or a normal deploy.

Afterwards check `just prod-status`, `just jobs-prod-status`, the version and sign-in.

Nothing removes the backups in `deploy/`; delete them by hand once a release is accepted.
`just prod-prune-images` removes old images. A rollback to a commit it removed is no
longer possible.

## Jobs Production Runtime

A Prefect server of production's own, one jobs API per environment, and the host worker.
[docker-container-topology.md](docker-container-topology.md) explains the split.

### Deploy order

1. Copy `jobs-service/.env.prefect-prod.example` to
   `~/.config/lukleh/besedy/jobs.env.prefect-prod` with mode 0600 and fill it in. Copy
   the scheduler credential to `jobs.env.prod`.
2. Start and register:

   ```bash
   just prefect-prod-up
   just jobs-prod-up
   just jobs-prod-deploy
   ```

3. Install the [host worker](recording-ingest.md#host-worker) at web's commit, with the
   same credential in `ingest-worker.env`.
4. Upload a short recording and check that it becomes playable. If web and the worker
   cannot reach each other, compare `BESEDY_JOB_SERVICE_SECRET` in the three env files.

### Prefect upgrades and state

The server and its clients must run the same version. An upgrade can change the Prefect
database, and an older server does not start on a changed one, so the way back needs a dump
from before. Web is down from step 3 to step 6, so nothing can be queued in between.

Work from the checkout of the new release:

1. Run `bash scripts/check_prefect_server_version.sh --production`. If it fails, note the
   old value of `PREFECT_IMAGE` in `jobs.env.prefect-prod`, then update or remove it. The
   check compares only the tag, so make sure that the image exists:
   `docker image inspect <resolved image> >/dev/null || docker pull <resolved image>`. Keep
   the old image too; the way back needs it.
2. Run `just prod-build` and `just jobs-prod-build`, to find a failing build before the outage.
3. Run `just _prod-quiesce`, then `systemctl --user stop besedy-ingest-worker`.
4. Save the Prefect database. The dump can hold secrets; delete it once the release is accepted.

   ```bash
   dump="$(mktemp ~/prefect-before-upgrade.XXXXXX)"
   docker exec besedy-prod-prefect-postgres \
     sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$dump" &&
     docker exec -i besedy-prod-prefect-postgres pg_restore -f /dev/null < "$dump" &&
     echo "Complete: $dump"
   ```

   Go on only if it prints `Complete`, and note the file name.
5. Run `just prefect-prod-down`, `just prefect-prod-up`, then `just prefect-prod-status`.
6. Run `just _prod-apply-with-jobs`, then `just _prod-check-deployed "$(git rev-parse HEAD)"`.
   That is `just prod-deploy-with-jobs` without building again during the outage.
7. Start the new worker: `just ingest-worker-deploy "$(git rev-parse HEAD)"`.

### Going back to the previous Prefect version

This also works when the new server does not start. Everything Prefect recorded since the
dump is lost. If the upgrade stopped before its step 5, the old server still runs: restore
the old value of `PREFECT_IMAGE`, if it had one, and do only step 4, in the checkout of the
previous release.

1. Stop what uses Prefect: `systemctl --user stop besedy-ingest-worker` and
   `docker stop besedy-production-web besedy-prod-jobs-api`.
2. Restore the old value of `PREFECT_IMAGE`, if it had one. In the checkout of the previous
   release run `just prefect-prod-up`. It may fail on the changed database; it is needed
   only to create the database container.
3. Put the dump back and start again. Do this also when step 2 succeeded: work queued since
   the dump would block the rollback of web.

   ```bash
   dump=<file from step 4 of the upgrade>
   docker stop besedy-prod-prefect-services besedy-prod-prefect-server
   docker exec -i besedy-prod-prefect-postgres sh -c '
     dropdb --force -U "$POSTGRES_USER" "$POSTGRES_DB" &&
     createdb -U "$POSTGRES_USER" "$POSTGRES_DB" &&
     pg_restore --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$dump" &&
     just prefect-prod-up
   ```

4. Run `just prefect-prod-status`. If the upgrade did not get to the backup in its step 6,
   web and the jobs API are still the old containers. Start them and the old worker again:

   ```bash
   just prod-restart
   bash scripts/run_jobs_compose.sh production start jobs-api
   systemctl --user start besedy-ingest-worker
   ```

   Otherwise run `just prod-rollback` as in [Rollback](#rollback), then deploy the previous
   worker as described there.

Never delete the Prefect database volume to recover from a problem. Queued runs would be
lost, and registering the deployments again does not bring them back.

## Cloudflare Tunnel

1. `cloudflared tunnel login`, then `cloudflared tunnel create besedy-tunnel`.
2. Copy `cert.pem` and `<TUNNEL_ID>.json` to `/etc/cloudflared/`.
3. In `/etc/cloudflared/config.yml` point the hostname to `http://localhost:3000` and end
   with `http_status:404`. Do not set `httpHostHeader`: the filter for
   [internal routes](security.md#internal-service-routes) depends on the public name.
4. `cloudflared tunnel route dns besedy-tunnel <hostname>`.
5. `sudo cloudflared --config /etc/cloudflared/config.yml service install && sudo systemctl enable --now cloudflared`.

If the tunnel does not connect, look at `journalctl -u cloudflared`. On a 502, check that
the web container is healthy.

## Monitoring & Alerts

The scripts in `web/scripts/` run from the operator's crontab. They need Docker, `jq`,
`logger` and `sendmail` (usually `msmtp`). Each one's header or code explains its checks
and thresholds; an empty `ALERT_EMAIL` or `REPORT_EMAIL` runs it without sending mail.

First copy `web/setup/backup/ops.env.example` to `~/.config/lukleh/besedy/ops.env` and
fill in the paths.

```cron
30 4 * * *   ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/correction-integrity-check.sh 2>&1 | logger -t besedy-correction
50 5 * * *   ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/mcp-usage-retention.sh      2>&1 | logger -t besedy-mcp-retention
0 6 * * *    ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/audit-check.sh              2>&1 | logger -t besedy-audit
30 6 * * 0   REPORT_EMAIL="..." BESEDY_COMPOSE_DIR=".../web" .../web/scripts/weekly-report.sh            2>&1 | logger -t besedy-weekly
45 6 * * *   ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/backup-health-check.sh      2>&1 | logger -t besedy-backup
5 7 * * *    ALERT_EMAIL="..."  BESEDY_COMPOSE_DIR=".../web" .../web/scripts/host-backup-health-check.sh 2>&1 | logger -t besedy-host-backup
0 7 1 * *    REPORT_EMAIL="..." BESEDY_COMPOSE_DIR=".../web" .../web/scripts/security-update-check.sh    2>&1 | logger -t besedy-security
*/15 * * * * ALERT_EMAIL="..." .../scripts/check_live_site.sh --host 2>&1 | logger -t besedy-site
```

A host that is down cannot report itself. To notice that too, run
`check_live_site.sh https://<public host>` from another machine.

## Backups

The host's daily snapshot job dumps the database, takes a snapshot and copies it off the
host. Setup, coverage and restore drills are in
[web/setup/backup/README.md](../../web/setup/backup/README.md). To restore production, see
[Rollback](#rollback).

## Troubleshooting

- **A migration fails:** compare `MIGRATE_PASSWORD` in the env file with the database.
- **Sign-in fails with `P2025` after the database stopped uncleanly:** an index is
  corrupt. Run
  `docker exec besedy-production-db psql -U besedy -d besedy -c "REINDEX DATABASE besedy;"`,
  then `just prod-restart`.
- **Sign-in fails with a callback error:** `AUTH_URL` must match the domain exactly,
  including `www`, and the redirect URI at Google.
- **Audio does not play:** UID 1001 must be able to read the files under `AUDIO_DIR`.
- **A change in `web.env.prod` has no effect:** run `just prod-deploy` from the live
  release's checkout, or `just prod-deploy-with-jobs` if that release was reached by a
  [rollback](#rollback). `just prod-restart` and `just prod-up` keep the old values, and
  `NEXT_PUBLIC_*` values are built into the image.
- **Logs:** `just prod-logs`, `journalctl -u cloudflared`, and daily files in
  `WEB_LOGS_DIR`.
