# Recording Ingest (Admin Upload)

System administrators upload recordings on **Admin -> Uploads**. The web app stores the file, and a
Prefect worker on the host runs the normal catalog pipeline on it and reports back. The
decision is in [ADR 0008](../adr/0008-web-recording-ingest.md); the flows are
`besedy/lib/prefect_jobs/flows/ingest_recording.py` and `remove_recording.py`.

Curators and catalog administrators (`publish_transcript`) open the same page only to
read how the uploads turned out. They get a shorter list from
`GET /api/catalogs/:id/uploads`, and every `/api/admin/ingest` route stays closed to them.

## Rules to keep

- No filesystem path is passed between web and worker. They see the uploads under
  different roots, and each derives paths from validated IDs and its own configuration.
- Every upload is scanned from a directory of its own, so a file left behind by a failed
  run can never enter a later ingest.
- A background job never moves the operator's "latest" symlinks.
- The new event stays unreleased. Releasing it is always a person's decision.
- An upload whose submit was attempted but not confirmed must not be discarded, because
  the worker may already be using the file. Submitting it again is safe.

- The shorter list never holds the error message, an e-mail address or a job detail. An
  error code without words of its own is sent as `unknown`, so a new code of the worker
  needs a text in both languages and a place in `INGEST_ERROR_CODES`.

## Paths and configuration

`web/.env.prod.example` and `jobs-service/host-worker/ingest-worker.env.example` describe
the variables. These have to agree with each other:

- The host's `[paths].uploads_dir` and `UPLOADS_DIR` in the web env file name the same
  directory, and `BESEDY_PATH_MAPPINGS` maps it to `/data/uploads`.
- That directory belongs to the group `UPLOADS_GID` with mode `2770`. The worker's user
  must be a member of the group.
- `BESEDY_JOB_SERVICE_SECRET` is the same in the web, jobs and worker env files.
- `INGEST_CHUNK_BYTES` stays below the proxy's request limit (100 MB at Cloudflare).
- `audio_artifacts_dir` and `text_data_dir` in the host `besedy.toml` are absolute.
  Relative ones would put the output inside the worker's checkout.

## Host worker

The worker needs the operator's Docker daemon, GPU backends, `ffmpeg` and `besedy.toml`,
so it runs on the host with the operator's privileges and not in a hardened container. In
production it has a checkout of its own, `~/worktrees/besedy/prod-ingest`, so that work
in the development checkout cannot change production. Do not remove that worktree.

Install once per host:

```bash
cp jobs-service/host-worker/ingest-worker.env.example ~/.config/lukleh/besedy/ingest-worker.env
# fill it in
sha="$(curl -s http://localhost:3000/api/version | jq -r .commit)"
just ingest-worker-deploy "$sha"    # creates the checkout, then asks for the unit
mkdir -p ~/.config/systemd/user
cp jobs-service/host-worker/besedy-ingest-worker.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable besedy-ingest-worker
just ingest-worker-deploy "$sha"    # starts the worker
loginctl enable-linger "$USER"
journalctl --user -u besedy-ingest-worker -f
```

Run `just ingest-worker-deploy <rev>` after every web release, with the commit production
web runs. `prod-deploy` does not do it, and the two sides must agree on their contract.
To roll back, deploy the previous revision. The pool is not paused, so a run claimed in
the second before the worker stops is killed; ingests are rare enough to accept that.

`journalctl --user -u besedy-ingest-worker | grep revision` shows which revision ran when
a flow failed.

For development, `just ingest-worker-run` starts the worker from the current checkout.
Restart it after `just setup-jobs`, which removes the `ml` extra it needs.

## Post-ingest command

System administrators can set one command on **Admin -> Uploads** that the worker runs after each
successful ingest. Because it runs with the operator's privileges, the host decides: it
runs only when `ingest-worker.env` enables it and holds exactly the same command as an
approved template. Keep the script in a place the web container cannot write to, and
restart the worker after changing the env file.

- A command that uses `{event_id}` runs only for an ingest that created an event, so once
  per event.
- It does not get the job-service, Prefect and Hugging Face secrets, but it does get the
  rest of the worker's environment, including a `GEMINI_API_KEY` if one is set.
- It has only the worker's `PATH`. A script that needs more, such as Node for
  `just artwork`, must load it itself.
- The next upload waits until it ends. A failure is only logged.

One use is event artwork: a script that has a coding agent read the transcript, generate
the images and upload them with the [artwork CLI](operations.md#event-artwork-cli). Such
an agent runs unattended on the production host while reading transcript text, so enable
it knowingly.

## Operations

- **Do not run `just catalog run-pipeline` by hand on a catalog while an ingest for it is
  running.** The lock is only between ingest flows.
- After a failed or cancelled ingest, run `just catalog check`. A killed run can leave
  recordings without a transcript.
- An ingest processes every pending recording of the catalog, so it can also finish work
  left over from manual runs. An older recording that cannot be processed is named in the
  step output and does not fail the upload; fix it or remove it with `catalog remove`.
- `event_exists` means that events already cover that place and date and nobody chose
  one. Attach the recording, or confirm a separate event, on the recording page.
- `sync_failed` means the ingest worked: click **Sync catalog** on the Catalog
  page in the administration.
- `derived_refresh_failed` after a removal means the recording is gone but the search
  index is not up to date: run `run-pipeline` by hand.
- `removal_owner_mismatch` means that another upload owns the recording. Keep the failed
  upload for the audit trail, and do not remove the recording by hash.
- If neither the final report nor its copy in Prefect could be stored, the run stays
  failed although its catalog work may be complete. Compare the catalog with the run
  before starting it again.

Release web, the jobs API and the worker from the same revision, with no ingest, removal
or index run active.
