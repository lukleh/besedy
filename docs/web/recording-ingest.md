# Recording Ingest (Admin Upload)

> **Last Updated:** 2026-11-17
> **Status:** Upload, process, auto-sync, status, and an unreleased event
> created from the place and date entered on upload.

Admins upload recordings on **Admin -> Ingest** (`/admin/ingest`). The web app
stores the file, submits an `INGEST` job to the jobs API, and a Prefect worker
running on the host executes the normal CLI pipeline. When the run finishes the
worker reports back and the web app re-syncs the catalog projection, so the
recording appears without a manual "Sync catalog" click.

Decision record: [ADR 0008](../adr/0008-web-recording-ingest.md).

## Flow

```
admin browser ── chunked PUTs ──▶ web  POST /api/admin/ingest/uploads
                                        PUT  /api/admin/ingest/uploads/:id/chunks/:n
                                        POST /api/admin/ingest/uploads/:id/finalize
        recording_intake row: UPLOADING ─▶ QUEUED
        web ──▶ jobs-api POST /catalogs/:catalog/ingest/jobs ──▶ Prefect flow run

host worker (work pool besedy-ingest-<env>, concurrency 1)
  ingest_recording_flow(catalog_id, intake_id, original_filename)
    1. find <uploads>/<catalog>/incoming/<intake>/source.<ext>
    2. audio hash (decoded PCM)  ── already in audio_catalog_<catalog>.csv?
         yes ─▶ move to <uploads>/<catalog>/rejected/<intake>/  ─▶ REJECTED/duplicate
         no  ─▶ move to <uploads>/<catalog>/accepted/<intake>/<name>.<ext> (+ .audiohash)
    3. python -m besedy.cli.catalog add <uploads>/<catalog>/accepted/<intake> --csv <csv> --no-symlink
    4. python -m besedy.cli.catalog run-pipeline --csv <csv> --no-symlink
       (exit 2 = other rows were skipped: accepted when the upload has a row
        in the archived manifest and a transcript.json for every pipeline
        transcription workflow, otherwise run_pipeline_failed naming the hash)
       (CLI children run with PYTHONUNBUFFERED=1 and BESEDY_JOB_RECORDS=1;
        structured progress records, and the duplicate check/catalog add, are sent to
        POST web /api/internal/ingest/<intake>/progress {step, total, label}
        best effort: a failed report is only logged)
    5. POST web /api/internal/ingest/<intake>/complete {status, audioHash, errorCode}
       (if this cannot be delivered the worker stores a structured result artifact
        in Prefect and fails the run; the web app applies that outcome later)
    6. on SUCCEEDED, run the admin's post-ingest command from the completion
       response with the event id (see "Post-ingest command")

web complete route: update recording_intake; on SUCCEEDED run syncCatalogGroup(),
    then create the recording's event from the upload's place and date
    (see "Event on upload")
web progress route: records the step on a QUEUED/RUNNING/REMOVING row (never
    its status); the first report of a run sets started_at
UI: shows "Step 4/9 · transcribe (…) · 12 min (total 18 min)", counted in the
    browser from the stored timestamps; rows without reports show the Prefect
    state name. Finished rows show the run's total duration.
UI: polls GET /api/admin/ingest while rows are QUEUED/RUNNING; those rows are
    reconciled against jobs-api GET /jobs/:id (status-guarded writes) so crashed,
    cancelled and callback-less runs end, and undelivered outcomes are applied.
```

Every filesystem path is derived from the validated `catalog_id` and
`intake_id` using the worker's own `besedy.toml`. The request also carries
non-path metadata (`original_filename` and `requested_by_id`), while removals
carry the validated audio hash. The web container and the host see the uploads
root under different paths (`/data/uploads` vs. the host directory), so no
filesystem path is ever passed across.

## Event on upload

The upload form asks for the recording's **location** and **date**. Both are
optional, but only together: leave both empty to create the event by hand
later. It also asks for the **recorder**, which is optional on its own and
goes only into the recording's metadata, never into the event. All of them are
stored on the `recording_intake` row (`location_id`, `date_year`,
`date_month`, `date_day`, `recorder_id`) and apply to every file of that
upload; the form clears them after an upload.

When the ingest succeeds and the catalog sync has the new recording, the web
app (`web/src/lib/ingest/event.ts`) writes the fields that were given into the
recording's metadata (a recorder-only upload leaves place and date untouched)
and, when a place and date were given, puts the recording on an event:

- the event chosen on the form (see below), as a further recording;
- otherwise the event an earlier file of the same upload got
  (`upload_batch_id`), as a further recording;
- otherwise a new **unreleased** event for that place and date, with the
  recording as its primary, through the same code as **Create event** on the
  recording page (`web/src/lib/catalog-events/create-from-recording.ts`).

The event id is
stored on the row (`event_id`), linked from the ingest page, and returned in
the completion response. Releasing the event stays a manual step. A recording
that already belongs to an event (an admin assigned it while the outcome
waited, or a concurrent completion of the same intake got there first) keeps
its metadata and reports that event.

The intake is `SUCCEEDED` either way; when no event was assigned the row says
why:

- `event_exists`: events already cover that place and date and no choice was
  made, so the recording is left unassigned; attach it or confirm a distinct
  event on the recording page. The form asks for the choice when it sees such
  events, but an event can appear after the form checked: a second upload for
  the same place and date queued while the first is still processing finds no
  event yet, makes no choice, and ends with `event_exists` once the first has
  created one.
- `event_not_created`: anything else (the uploader was deleted, the recording
  is not actionable, the transaction failed); the message has the detail.
- `metadata_not_saved`: only a recorder was given and saving it failed.

If the uploading user was deleted, nothing is written (every metadata change
is audited under its actor), and the row reports `event_not_created` or
`metadata_not_saved`. When creating the event fails, the place, date and
recorder written in the same transaction are rolled back too, and the message
says so.

An undelivered outcome that a later admin poll applies goes through the same
step. Removing the recording later detaches it from the event like any other
removal; the now empty event is kept unreleased.

### Choosing an existing event

Once a location and date are filled in, the form asks
`GET /api/admin/ingest/event-candidates` (admin only) for the events that
already cover them, the same match that would give `event_exists`. If there
are any, the form requires a choice before uploading:

- **Add to <event>** stores `target_event_id`; every file of the upload is
  added to that event. Adding to a released event publishes the recordings
  right away, as attaching on the recording page does.
- **New, separate event** stores `create_distinct_event`; the first file
  creates a new event at the next session index, and the rest join it.

The form blocks the upload while that lookup is loading, and when it fails
(with a retry).

Attaching uses the same code as the event page
(`web/src/lib/catalog-events/attach-recordings.ts`). An event without a
primary recording (its only recording was removed) gets the joined recording
as its primary, so it is also the recording a post-ingest event command runs
for. If attaching fails (for example the recording is already on another
event), the row reports `event_not_created` with the reason. A chosen event
that is deleted before the ingest finishes is not reported:
`target_event_id` is cleared with it, so the recording then joins its batch's
event or creates a new one, as if no event had been chosen.

## Post-ingest command

Admins set one command on **Admin -> Ingest** (card **Post-ingest command**)
that the host worker runs after each successful ingest. It is stored on the
catalog (`workflow_group.ingest_post_command`), read and written through
`GET`/`PUT /api/admin/ingest/post-command` (admin only, same-origin writes),
and every change is audited as `CATALOG_UPDATED` with the previous and the new
value.

- Single line, at most 2000 characters. The worker splits it like a shell
  would split it, but never runs a shell; `{event_id}`, `{audio_hash}`,
  `{catalog_id}` and `{intake_id}` are filled in. Any other `{name}`, an
  unclosed quote or a trailing backslash is rejected on save.
- The catalog settings route (`/api/catalogs/:id`), open to catalog admins,
  leaves the command out.
- The web app sends the saved command in its response to the worker's
  `SUCCEEDED` report (`postIngestCommand`), so the command that runs is the
  one saved when the ingest finished.

The worker runs it only when its host env file enables it:

| Variable (`ingest-worker.env`) | Meaning |
| --- | --- |
| `BESEDY_INGEST_POST_COMMAND_ENABLED` | `1` enables the optional hook |
| `BESEDY_INGEST_POST_COMMAND_TEMPLATE` | Exact approved argument template, including placeholders. An empty value disables execution |
| `BESEDY_INGEST_POST_COMMAND_TIMEOUT` | seconds before its process group is stopped; default `3600` |

The worker compares the entire argument list against the host template before
substituting any recording values. Use an operator-owned executable and script
location outside the web container's writable mounts. Changes to the command
or arguments require local approval and a worker restart.

`ingest_recording_flow` runs it after the web app accepted the `SUCCEEDED`
report, so the recording, its metadata and its event exist. `{event_id}` is
only the event this recording created (it is the event's primary,
`postIngestEventId` in the completion response); a recording that joined an
existing event, or got none, has no `{event_id}`, so a command that uses it,
such as an artwork script, runs once per event (see "Event on upload").

It runs once per flow run. A retried report that the web app had already
applied (`alreadyFinal`, typically after a lost response) still gets the
command and runs it; a rerun of the whole flow cannot, because the upload is
then a duplicate. It does not run when the result only reached the web app
through the Prefect artifact. Its working directory is the worker user's
home, and it gets the worker environment without `BESEDY_JOB_SERVICE_SECRET`,
`HF_TOKEN` and `PREFECT_API_AUTH_STRING`.

Output goes to the flow run log in Prefect and to the worker journal, prefixed
`[post_ingest]`, with the exit code at the end. The worker waits for the
command's process, not its output: if a process it started leaves the process
group and keeps the output open, the worker stops reading 5 s after the
command ended and logs that. A failure, a timeout or an
invalid command is only logged: the intake stays `SUCCEEDED`. The worker runs
one flow at a time, so the next upload waits until the command finished.
Changing the switch or the timeout needs a worker restart
(`systemctl --user restart besedy-ingest-worker`); changing the command does
not.

### Example: a host script per new event

The command is usually a script kept on the host, outside this repository,
together with whatever it needs:

```text
/home/<user>/hooks/new-event.sh {event_id} {audio_hash}
```

It receives the event and the hash of the ingested recording. For an event
the upload created, that recording is its primary, so the script needs no
lookup to find the transcript. Set `BESEDY_INGEST_POST_COMMAND_TIMEOUT` to cover its
longest run. A script that needs tools missing from the worker's PATH (Node,
for `just artwork`) has to load them itself.

One use is event artwork: a script that hands a prompt to a coding agent,
which reads the recording's transcript, generates the two images and uploads
them with `just artwork create` and `just artwork publish` (see
[Event artwork CLI](operations.md#event-artwork-cli)). Such an agent runs
unattended with the worker user's privileges on the production host while
reading transcript text, so enable it knowingly. The event is unreleased, so
published artwork is not public until an admin reviews and releases the event.

## Job records and recovery

`besedy.lib.job_records` defines a versioned envelope:
`{"protocol":"besedy-job","version":1,"kind":"progress|result","payload":{...}}`.
The worker enables JSON-line records for CLI children with `BESEDY_JOB_RECORDS=1`.
Human headings and diagnostics remain readable logs, with no protocol meaning.
Pipeline steps emit progress records; ColBERT's JSON command emits one result
record. The worker requires exactly one result when a command needs one, without
retaining the full output. Normal operator CLI output is unchanged.

If completion callbacks exhaust their existing retries, ingest/removal writes a
`besedy-job-result` artifact to Prefect's server database, with its own retry
policy. Its result record includes the catalog, intake, and flow attempt. The
jobs API reads only the artifact for the exact failed flow run and current
attempt; the web app validates the record version and matching catalog/intake
before applying the existing guarded transition and catalog sync/removal cleanup.
No worker-local result filesystem is required. If both callback delivery and
artifact storage fail, the run remains failed and needs operator recovery.

Deploy the web app, jobs API, and host worker checkout/deployment from the same
revision. Drain active ingest/removal/correction-index runs and stop new worker
work before switching all three, then restart the worker. The prose protocol is
retired: historical callback failures containing only the old exception marker
need explicit operator reconciliation from the catalog and run history, rather
than automatic interpretation of their messages. Do not blindly rerun an ingest
whose catalog work already completed.

## Paths and configuration

| Where | Setting | Value |
| --- | --- | --- |
| Host `besedy.toml` (worker + CLI) | `[paths].uploads_dir` | host directory, e.g. `/srv/besedy/uploads` |
| Web env file (`web.env.<mode>`) | `UPLOADS_DIR` | the same host directory; mounted rw at `/data/uploads` |
| Web env file | `UPLOADS_GID` | numeric group shared by container UID 1001 and the host worker user |
| Web env file | `BESEDY_PATH_MAPPINGS` | must include `<host uploads dir>=/data/uploads` because catalog rows point at the host path |
| Web container toml (`web/besedy.docker.toml`) | `[paths].uploads_dir` | `/data/uploads` |
| Web env file (optional) | `INGEST_CHUNK_BYTES` | default 50 MB; keep below the edge proxy body limit (Cloudflare: 100 MB) and Next's `experimental.proxyClientMaxBodySize` (100mb in `web/next.config.ts`) |
| Web env file (optional) | `INGEST_MAX_UPLOAD_BYTES` | default 4 GB |
| jobs env (`jobs.env.<env>`) | `PREFECT_INGEST_WORK_POOL`, `PREFECT_INGEST_DEPLOYMENT_NAME`, `PREFECT_INGEST_FULL_DEPLOYMENT_NAME`, `PREFECT_INGEST_CONCURRENCY_LIMIT` | defaults `besedy-ingest-<env>`, `ingest-<env>`, `ingest_recording_flow/ingest-<env>`, `1` |

The uploads root must be owned by the `UPLOADS_GID` group, have mode `2770`, and
be writable by the web container user (UID 1001 in production) **and** the host
worker user. Add the worker user to that group. Compose adds the same numeric
group to the web container, and the web app creates its subdirectories with
setgid mode `2770`, so new content inherits the shared group without making the
upload tree world-writable.

Layout on disk:

```
<uploads_dir>/
  <catalog_id>/
    incoming/<intake_id>/.chunks/0.part  # immutable parts while uploading
    incoming/<intake_id>/source.mp3      # assembled on finalize; queued input
    accepted/<intake_id>/<name>.mp3      # permanent; catalog Full Path, dir = Scan Root
    accepted/<intake_id>/<name>.mp3.audiohash
    rejected/<intake_id>/source.mp3      # duplicates, kept for inspection
```

Each intake gets its own `accepted/<intake_id>/` directory, and that directory
is what `catalog add` scans (and records as `Scan Root`): exactly one file per
run, so earlier uploads are never re-hashed and a file left behind by a run that
failed after the move can never be picked up by a later ingest. Both CLI calls
use `--no-symlink` so the operator's `audio_catalog*`,
`audio_staged` and `transcripts` "latest" symlinks are never re-pointed by a
background job.

## Host worker

The flow needs the operator's Docker daemon, GPU backends, `ffmpeg` and the host
`besedy.toml`, so the worker runs on the host, not in the hardened jobs
containers. Source files:

- `jobs-service/host-worker/besedy-ingest-worker.service` - systemd user unit
- `jobs-service/host-worker/ingest-worker.env.example` - required environment
- `jobs-service/host-worker/run-worker.sh` - the worker start command, shared by the unit and `just ingest-worker-run`
- `besedy/lib/prefect_jobs/flows/ingest_recording.py` - the flow

The production worker runs from its own checkout,
`~/worktrees/besedy/prod-ingest`, with its own locked venv. Merges, branch
switches or `just setup` in the dev checkout therefore never change production
ingest; only `just ingest-worker-deploy` does. The checkout is a locked git
worktree, so `git worktree remove` and `web/scripts/worktree-report.sh` leave
it alone; do not remove it while the unit is installed.

Install (once per host). The first deploy creates the checkout and stops at the
unit check, so systemd never points at a missing directory:

```bash
cp jobs-service/host-worker/ingest-worker.env.example ~/.config/lukleh/besedy/ingest-worker.env
# fill in PREFECT_INGEST_WORK_POOL, BESEDY_INTERNAL_BASE_URL, BESEDY_JOB_SERVICE_SECRET,
# BESEDY_CONFIG, RAG_BACKEND_KEY, HF_TOKEN, PATH
sha="$(curl -s http://localhost:3000/api/version | jq -r .commit)"
just ingest-worker-deploy "$sha"    # creates ~/worktrees/besedy/prod-ingest, then asks for the unit
mkdir -p ~/.config/systemd/user
cp jobs-service/host-worker/besedy-ingest-worker.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable besedy-ingest-worker
just ingest-worker-deploy "$sha"    # starts the worker
loginctl enable-linger "$USER"
journalctl --user -u besedy-ingest-worker -f
```

Deploy with `just ingest-worker-deploy <rev>` at the revision production web
runs (`curl -s http://localhost:3000/api/version | jq -r .commit`), so the
flows and the web completion callback agree; `prod-deploy` does not do this for
you. Run it from any worktree of the repository that contains the recipe: the
idle check imports `besedy` from the invoking checkout, so that checkout must
have `maintenance.py --work-pool`, while `<rev>` itself may be older. The recipe reads
`~/.config/lukleh/besedy/ingest-worker.env`, the unit's environment file. It:

1. creates the checkout on first use, or refuses if it has local changes;
   refuses a revision whose `uv.lock` does not match its `pyproject.toml`
   (`uv lock --check`, before anything is stopped);
2. refuses unless the installed unit runs from `~/worktrees/besedy/prod-ingest`
   (after changing the unit, copy it again and `systemctl --user daemon-reload`),
   and refuses a revision without `run-worker.sh` while the installed unit starts it;
3. while the worker is running, refuses if any flow run on
   `PREFECT_INGEST_WORK_POOL` is scheduled, pending, running, paused or
   cancelling (`python -m besedy.lib.prefect_jobs.maintenance --work-pool
   <pool>`), because stopping the worker would kill it;
4. asks for confirmation, checks again, stops the unit, checks out the revision
   (detached), runs `uv sync --locked --extra jobs --extra ml` and starts the
   unit again.

Uploads made while the worker is stopped wait in the Prefect queue. To roll
back, deploy the previous revision; the recipe prints it if a step fails. A
stopped worker skips the idle check, so queued uploads never block that
redeploy. The pool is not paused, so a run the worker claims in the second
between the last check and the stop is killed; ingests are rare enough that
this is accepted.

The checkout path no longer changes per deploy, so the unit logs the revision
it runs on every start. To tie a failed flow run to a revision, find the last
`revision` line before it:

```bash
journalctl --user -u besedy-ingest-worker | grep revision
```

Keep `audio_artifacts_dir` and `text_data_dir` in the host `besedy.toml`
absolute: a relative value resolves against the checkout the worker runs from,
so ingest output would land inside `~/worktrees/besedy/prod-ingest`. An empty
value for either is an error.
`uploads_dir` and `corrections_dir` resolve under those two when relative, and
transcript generations use `<transcripts_dir>/transcripts_<source-id>` under each
process's text-data root. The TOML parent defaults to `transcripts`; keep its
value aligned in host and container configuration.

For development run the worker in the foreground from the dev checkout with
`just ingest-worker-run` (defaults to pool `besedy-ingest-dev`).

Both go through `run-worker.sh`, which starts the worker with the locked
`jobs` and `ml` extras: the flows run `rag-colbert-index`, which chunks transcripts with a `transformers` tokenizer on
the host. `just setup-jobs` is an exact sync that removes the `ml` extra from
the dev venv, so restart `just ingest-worker-run` after running it.

The unit's `ExecStart` only calls `run-worker.sh` from the deployed checkout, so
a change to the extras or flags reaches production with
`just ingest-worker-deploy`, without re-copying the unit. A unit installed
before this script existed still carries the old inline command: deploy a
revision that contains `run-worker.sh` first, then copy the unit and
`systemctl --user daemon-reload` once. After that, the recipe refuses a
rollback to a revision without the script (it prints the `git show` command
that installs that revision's unit). The development recipe uses the same
locked command, so it refuses a stale lock: run `uv lock` after changing
`pyproject.toml`.

Register the ingest, removal and correction-index deployments on the same pool:

```bash
just jobs-dev-deploy    # or jobs-test-deploy / jobs-prod-deploy
```

`BESEDY_JOB_SERVICE_SECRET` must match the web environment the worker reports
to (`BESEDY_INTERNAL_BASE_URL`, `http://127.0.0.1:3000` for production web).

Security note: the worker runs with the operator's privileges. It resolves
paths only from `catalog_id` (`YYYYMMDD_HHMMSS`) and `intake_id` (lowercase
alphanumeric), validates the audio hash, sanitises the display filename, and
never interpolates input into a shell (argv lists only).

## Statuses and error codes

| Status | Meaning |
| --- | --- |
| `UPLOADING` | chunks still arriving; `DELETE /api/admin/ingest/uploads/:id` aborts |
| `QUEUED` | job created in Prefect, worker has not started |
| `RUNNING` | flow running (`prefectStateName` shows the Prefect state) |
| `SUCCEEDED` | catalog updated and projection re-synced; `audioHash` links to the recording |
| `REJECTED` | `duplicate` - same decoded audio already in the catalog; `audioHash` is the existing recording |
| `FAILED` | see `errorCode` |
| `CANCELLED` | cancelled in the Prefect UI |
| `REMOVING` | removal flow running on the host worker |
| `REMOVED` | recording removed from this catalog and its catalog-owned derived data deleted (row kept for the audit trail) |

Error codes: `submit_failed` (the jobs API rejected the submit with a 4xx;
file removed), `undecodable_audio`, `intake_missing`, `intake_invalid`,
`catalog_missing`, `accepted_exists`, `catalog_add_failed`,
`run_pipeline_failed`, `ingest_failed` (unexpected), `worker_failed` /
`worker_cancelled` (terminal Prefect state without a completion report),
`job_missing`, `completion_missing` (Prefect finished but no report arrived; the
catalog was re-synced), `sync_failed` (ingest succeeded but the projection sync
failed - click **Sync catalog**), `event_exists` / `event_not_created` (ingest
succeeded but no event was assigned; see "Event on upload"),
`metadata_not_saved` (ingest succeeded but the recorder was not saved).

If the jobs API is unreachable or misconfigured at finalize, the row stays
`UPLOADING` with the file kept and the page shows **Retry submit**. If the
worker cannot deliver its final report (web down during the retry window), it
stores the structured outcome in a Prefect artifact and fails the run. The next
admin poll reads the matching flow attempt's result and syncs the catalog.

## Operations

- Do not run `just catalog run-pipeline` by hand on a catalog while an ingest
  for it is RUNNING; the flow holds a per-catalog lock only against other
  ingest flows, not against the operator shell.
- After a `FAILED` or `CANCELLED` ingest run `just catalog check` for that
  catalog. Every transcript writer publishes `transcript.json` atomically, so a
  killed run does not leave a truncated file, but it can leave recordings
  without a transcript, and `check` reports them.
- `run-pipeline` processes every pending row of the catalog, so an ingest can
  also finish work left over from manual runs. This is intentional. An older
  row that cannot be processed (missing source, undecodable file, unreadable
  transcript) is skipped and makes `run-pipeline` exit 2; it does not fail
  later uploads. Its step output names the row; fix or `catalog remove` it.
- Production preflight adds: `UPLOADS_DIR`, `UPLOADS_GID` and
  `BESEDY_PATH_MAPPINGS` in the web env file; a group-owned mode-`2770` uploads
  root; `uploads_dir` in the host toml; the `PREFECT_INGEST_*` entries in
  `jobs.env.prod`; `just jobs-prod-deploy`; and the running host worker unit.

## Removing an ingested recording

Every row on **Admin -> Ingest** in a finished state has a **Remove** action
(confirm dialog). Before removing by hash, the worker checks every matching
primary source under the catalog ingest lock. If another intake owns the
recording (for example, a successful retry after a failed catalog add), the
worker reports `removal_owner_mismatch` and leaves both intakes' files and
shared web data untouched. An absent row allows a partially completed removal
to resume.

The two removal paths are

- The recording reached the catalog (`SUCCEEDED`, or `FAILED` after the file
  was accepted): the row becomes `REMOVING` and the host worker runs
  `remove_recording_flow` (`besedy/lib/prefect_jobs/flows/remove_recording.py`):
  `catalog remove --hash <hash> --execute --delete-source` (drops the hash from
  `audio_catalog_<TS>.csv` and its `_loudness`, `_loudness_normalized`,
  `_loudness_archived`, `_duplicates` and `_joined` generations, where joined
  rows match on `Output Hash` so a join that used the hash as a source part
  keeps its provenance; deletes the
  source file + `.audiohash` unless another catalog references that same path,
  the staged WAV and the archived audio unless another catalog's manifest lists
  that same file, every
  selected catalog's `transcripts_<TS>/<backend>/<model>/<hash>/` and
  `speaker_diarization/*/<hash>/`, and deletes
  `speaker_embeddings/*/file/<hash>/` only if no other catalog references the
  hash), then `catalog run-pipeline --no-symlink`
  so the incremental ColBERT sync prunes the hash from the chunk store, FTS and
  PLAID index (no rebuild; the query server reloads on the next query) and
  `cluster-speakers` rebuilds without it, then removes the intake directories
  and reports `REMOVED`. It reports progress like an ingest (`catalog remove`,
  then the `run-pipeline` steps); the row's earlier progress is cleared when it
  becomes `REMOVING`. The web app deletes the recording's event assignment
  (when it was the primary, the event's next playable recording becomes primary;
  with none left, the event is unreleased but kept), curated metadata,
  catalog metadata, notifications and listeners' bookmarks in that catalog.
  Playback progress is globally keyed by hash, so it is deleted only if no
  other catalog still references the recording. The projection is then re-synced.
- The recording never reached the catalog (`REJECTED` duplicate, early failure,
  `CANCELLED`): only the upload files are deleted and the row becomes `REMOVED`
  immediately. A rejected intake's hash belongs to the *existing* recording it
  duplicated, which is never touched.

`catalog remove` is also usable by hand (dry run without `--execute`); CSV rows
are dropped only after every artifact deletion succeeded, and the rewrites are
atomic. A failed removal run shows `remove_failed` and keeps the hash so it can
be retried; `derived_refresh_failed` means the recording is gone but the
`run-pipeline` refresh failed - run it manually.

### Cleaning up a failed intake after an ownership mismatch

If **Remove** reports `removal_owner_mismatch`, keep the failed intake row
as the audit record. Retrying removal by hash could affect a replacement
recording if its catalog entry later changes. To reclaim private upload space
on the host, follow these steps.

1. Record the failed intake ID, catalog ID and hash. Pause submissions and
   manual catalog edits, drain the ingest pool and confirm it is idle.
2. Check the current primary CSV's **Full Path** and **Scan Root** for that
   hash. Confirm the owning source is outside the failed intake. Check other
   catalogs, duplicate reports and correction workspaces for references to
   the failed intake's paths. Stop if anything still uses them or if ownership
   is uncertain.
3. Under the host's configured `uploads_dir/<catalog_id>/`, inspect only
   `incoming/<failed_id>/`, `accepted/<failed_id>/` and `rejected/<failed_id>/`.
   Stop on symlinks or unexpected paths. Move unreferenced directories to a
   private quarantine outside the scan roots, preserving the intake ID.
4. Verify the replacement still plays and its original file and sidecar are
   intact before resuming submissions. Retain the quarantine until the next
   verified backup, then discard only those quarantined files.

Leave shared artifacts and database rows in place. Do not run
`catalog remove --hash` to clean up the failed attempt.

## Follow-ups (phase 2)

- Collect title/recorder on upload, and offer an existing event for the same
  place and date instead of reporting `event_exists`.
- Cancel from the web UI (needs process-group signalling verified end-to-end).
- Scope `run-pipeline` to the uploaded hash instead of all pending rows.
