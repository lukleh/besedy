# Backup Layout

Besedy uses two host-side rsnapshot roots.

- `rsnapshot_projects` at `<backup root>/rsnapshot`
  - generic backup of the operator's project directory, which holds the
    checkout and the data, artwork and source directories; list them in
    `PROJECT_REQUIRED_PATHS` in the ops env file so the health check verifies
    every snapshot contains them
- `rsnapshot_besedy_extra` at `<backup root>/rsnapshot_besedy_extra`
  - Besedy-specific non-project paths that are not covered by the generic project backup

The extra snapshot root is driven by [rsnapshot-backup.sh](../../scripts/rsnapshot-backup.sh) with
`SNAPSHOT_MAP_FILE` pointing at your private `besedy-extra.paths` (copy it
from [besedy-extra.paths.example](./besedy-extra.paths.example)).

Each map row is `source|label` with an optional third field:
`source|label|/absolute/path/to/include-file`. The include file uses native
rsync rules and applies only to that source. Its path must have no whitespace
or commas. Its last non-comment rule must be exactly `- *` without padding,
so unlisted paths are omitted. A missing, empty or invalid include file stops the
run before database hooks or snapshots; it never widens backup coverage.

Use [audio.include](./audio.include) for the `besedy_audio` source. It selects
the `audio_archived` and `audio_staged` aliases and every timestamped generation
of those two families. Future generations are included automatically;
training outputs, model directories, experiments and other new root entries
stay outside coverage until deliberately added. Keep the source and snapshot
label unchanged so existing restore paths still work. The other mapped
sources retain their existing coverage.

Keep the private map and include file outside deployment checkouts. Set
`EXTRA_MAP_FILE` in `ops.env` to the same map used by `SNAPSHOT_MAP_FILE`, so
the runner and coverage checks read one selection policy. Both the runner and
host health helper must support the optional field before switching the map;
the weekly report uses its sibling host health helper.

The project profile should likewise retain its explicit top-level selection
of valuable project/data directories. Dependency and cache rules can still
omit regenerable subtrees inside selected directories. Avoid blanket model
file-extension rules: binary files can also belong to a required RAG index.
Previous snapshots keep their recorded contents until normal retention
expires; changing selection does not require rewriting backup history.

Current labels inside `rsnapshot_besedy_extra/<interval>.N/`:

- `audio/besedy_audio`
- `audio/original`
- `state/db_dumps`
- `config/lukleh_besedy`
- `state/web_logs`

Example tree:

```text
<backup root>/rsnapshot_besedy_extra/
  daily.0/
    audio/
      besedy_audio/
      original/
    state/
      db_dumps/
      web_logs/
    config/
      lukleh_besedy/
```

The weekly report and `host-backup-health-check.sh` validate Besedy coverage
across both snapshot roots. Both read their snapshot-root and log-file paths
from an ops env file: copy [ops.env.example](./ops.env.example) to
`~/.config/lukleh/besedy/ops.env` (or set `BESEDY_OPS_ENV`); they exit with an
error if a path is unset.

The remote sync copies every retained snapshot and preserves hard links, so its
run time grows with the file count per snapshot times the number of snapshots.
`host-backup-health-check.sh` warns when that sync gets slow or the synced file
count jumps; `web/scripts/backup-growth-report.sh` shows which top-level
directories caused it. Keep regenerable trees (dependency folders, caches,
throwaway git worktrees) out of the backed-up project directory or in the backup
exclude file.

## Host runner configuration

The versioned runner contains no host-specific defaults for sources, snapshot
roots, logs, locks, NAS addresses, password files, or alert recipients. Copy
[snapshot.env.example](./snapshot.env.example) into a private location outside
the checkout, create a separate profile for each snapshot root, and set its
permissions to `0600`. The profile is trusted shell configuration, like `ops.env`;
quote paths containing spaces. A profile may source the private `ops.env` to
reuse the monitoring paths and NAS settings.

Use `SOURCE_DIR` for the project profile and `SNAPSHOT_MAP_FILE` for the extra
profile. Configure each profile's existing snapshot root, generated rsnapshot
config, logs, locks, sync destination, credential file, exclusions, and retention.
Keep its values consistent with the monitoring settings in `ops.env`.

```bash
SNAPSHOT_ENV_FILE=/path/to/private/projects.env bash web/scripts/rsnapshot-backup.sh daily
SNAPSHOT_ENV_FILE=/path/to/private/extra.env bash web/scripts/rsnapshot-backup.sh daily
```

Settings may instead be supplied directly as environment variables. Missing
required paths fail explicitly; there is no fallback to a particular host.
Install `rsnapshot`, `rsync`, `flock`, Docker Compose, and `jq` before scheduling
the jobs. The repository now includes the runner that invokes the hooks, so a
replacement host does not need an unversioned snapshot implementation.

## Daily database backup

The `backup` Compose service is a one-shot dump, not a continuously running
container. The daily extra snapshot job invokes `db-snapshot-hook.sh before`
under its existing snapshot lock, creates and validates a fresh dump, then
snapshots and syncs normally. Its `after` hook downloads that exact dump from
the NAS and compares SHA-256 and gzip integrity with the fresh source. Hook
failures cause an alert and a nonzero job result; a failed dump does not prevent
the ordinary audio and other data backup.

Set `BESEDY_COMPOSE_DIR` to the production deployment's `web` directory and set
both `BEFORE_SNAPSHOT_HOOK` and `AFTER_SYNC_HOOK` to its
`web/scripts/db-snapshot-hook.sh` in the private extra profile. The versioned
runner invokes these hooks, exports its snapshot settings, and keeps its existing
snapshot lock until verification finishes. Weekly/monthly/yearly jobs are unchanged.

Configure `DB_BACKUP_REMOTE_TARGET`, `DB_BACKUP_PASSWORD_FILE`, and
`DB_BACKUP_MAX_AGE_HOURS=24` in `ops.env`. The remote target must match that
job's `SYNC_TARGET`, including its trailing slash. The Compose backup mount
must match `BACKUP_DIR`; its snapshot map must use the `state/db_dumps` label.
The source directory retains seven automatic dump files; versioned snapshots
retain the older recovery points according to their existing retention settings.
Dump filenames use UTC timestamps.

Successful NAS readback writes `BACKUP_DIR/.nas-verified.tsv` atomically with
the dump name, dump-start timestamp, checksum, verification time, and remote
target. The daily host health check reads this receipt, enforces the 24-hour
dump-age limit, and downloads and checks the NAS copy again. It does not treat
the existence of a local dump or a recent sync log as proof of a fresh NAS copy.
The local dump health check expects no permanently running backup container.

The schedule remains once daily. Actual dump and transfer time can make the
previous recovery point slightly older than 24 hours while the next run finishes;
a missed or failed run must not silently show healthy status.

Avoid overlapping scheduled dumps, manual/deployment dumps, and restores.
Pause the schedule and wait for active dumps to finish before database
maintenance. A daily run that is already waiting for the lock still starts its
dump later, so let waiting runs finish or stop them too. This coordination is
the operator's responsibility; stopping the regular Compose backup service alone
does not pause the host schedule.

To test restoration, download a trusted dump from the NAS into a private recovery
directory and run `bash web/scripts/db-backup-restore-test.sh /path/to/dump.sql.gz`.
It uses an already installed `postgres:18-bookworm` image, with no network,
published ports, persistent DB volume, or production mounts. It restores into a
temporary RAM-backed database, checks tables and app-role access, and removes
the test container on exit. This is a manual drill, not an additional schedule.
For a pre-baseline dump containing vector objects, set
`DB_RESTORE_TEST_IMAGE=pgvector/pgvector:pg18` to use the matching older image.

Recommended host crontab for the extra root:

```cron
0 15 * * * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh daily
10 15 * * 0 SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh weekly
20 15 1 * * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh monthly
30 15 1 1 * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh yearly
```

All intervals of one profile share its `LOCK_FILE`. A run that finds the lock
taken waits for it, so the weekly, monthly and yearly runs follow a daily run
that takes longer than the gap between them. After `LOCK_WAIT_SECONDS` (default
43200, 12 hours) the run gives up, sends an alert and exits nonzero; start that
interval by hand once the blocking run is resolved.

- Every run includes the remote sync, which has taken close to four hours at its
  slowest. The default lets the yearly run outwait three such runs.
- Keep the limit under 24 hours, so a waiting run is gone before the next run of
  the same interval arrives. A daily run that arrives while a longer interval
  is still running waits in the same way, and its dump starts late.
- Waiting runs normally start in the order they arrived. Another order is
  harmless: each longer interval still takes over the oldest snapshot of the
  next shorter one, at most one rotation earlier or later.
