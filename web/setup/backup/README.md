# Backup Layout

Two host-side rsnapshot roots, both copied to a NAS:

- `<backup root>/rsnapshot`: the operator's project directory, with the checkout and the
  data, artwork and source directories.
- `<backup root>/rsnapshot_besedy_extra`: what lies outside it, namely the pipeline's audio,
  the original audio, the database dumps, the configuration and the web logs.

What to keep in mind when you change what is backed up:

- **New directories are not backed up until someone adds them.** [audio.include](./audio.include)
  selects only the archived and staged audio, including future generations of both.
  Training output, models and experiments stay out on purpose.
- Keep source and label names in the map, or the restore paths change.
- The off-host copy preserves hard links, so its run time grows with the number of files
  times the number of snapshots. Keep dependency folders, caches and throwaway worktrees
  out. `web/scripts/backup-growth-report.sh` shows what grew.
- Do not exclude files by a model's file extension: the search index contains such files.

## Setup

Install `rsnapshot`, `rsync`, `flock`, Docker Compose and `jq`. Then copy these templates to
private places outside the checkout and fill them in; their comments explain the values:

- [snapshot.env.example](./snapshot.env.example), once per root, with mode `0600`
- [besedy-extra.paths.example](./besedy-extra.paths.example), the map of the extra root
- [audio.include](./audio.include), unchanged; the map names your copy, so that switching
  the checkout cannot change what is backed up
- [ops.env.example](./ops.env.example) as `~/.config/lukleh/besedy/ops.env`, for the health
  checks

The health checks trust `ops.env`, so its paths have to match the profiles.
`EXTRA_MAP_FILE` names the same map as `SNAPSHOT_MAP_FILE`, and `DB_BACKUP_REMOTE_TARGET`
equals the extra job's `SYNC_TARGET`, including the slash at its end.

Host crontab for the extra root:

```cron
0 15 * * * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh daily
10 15 * * 0 SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh weekly
20 15 1 * * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh monthly
30 15 1 1 * SNAPSHOT_ENV_FILE="/path/to/private/extra.env" bash /path/to/besedy/web/scripts/rsnapshot-backup.sh yearly
```

Runs of one profile wait for each other for up to 12 hours, because the off-host copy has
taken close to four. A run that gives up sends an alert; start that interval by hand once
the blocking run is resolved. Keep `LOCK_WAIT_SECONDS` under 24 hours, so that a waiting
run is gone before the next one of its kind.

## Daily database backup

The daily run of the extra root dumps the database first. Afterwards it downloads the dump
from the NAS and compares it, because neither a local dump nor a clean sync log proves
that a good copy exists elsewhere. If the dump fails, the other data is still backed up and
an alert is sent. There is one dump a day, so up to a day of changes can be lost, and a
little more while a run is still going.

**Pause the schedule before database maintenance, a deployment or a restore**, and wait for
active and waiting runs or stop them. A run that waits for the lock still starts its dump
later, and stopping the Compose service does not pause the schedule.

## Restore drill

Download a dump from the NAS into a private directory and run
`bash web/scripts/db-backup-restore-test.sh /path/to/dump.sql.gz`. It restores into a
temporary database and touches nothing in production. For a dump from before November 2026
set `DB_RESTORE_TEST_IMAGE=pgvector/pgvector:pg18`.
