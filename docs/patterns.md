# Development Patterns

Conventions the code cannot state in one place. Structure, commands and naming
are in [AGENTS.md](../AGENTS.md).

## Errors

- **Expected failure** (missing optional tool, invalid input): return `None`, or
  `(None, "reason")` when the caller needs the reason, and `(result, None)` on
  success. Raise `RuntimeError` for setup that must be fixed, `ValueError` for bad
  values, `FileNotFoundError` for a missing required file. Prefer these to a new
  exception class; add one only when callers must tell it apart, as
  `HashDecoderMismatchError` does.
- **Batches** never stop at the first failure. Collect successes and failures and
  report both at the end.
- **Validators** return a `list[str]` of problems, empty when valid, and never
  raise on invalid data.
- **JSON** is read with `load_json_utf8()`, which names the file for undecodable
  bytes and for malformed JSON. Bare `json.loads` does not.
- **Exit codes:** 0 success, 1 failure, 2 (`EXIT_ROWS_SKIPPED`) when a per-row step
  ran but skipped rows; `run-pipeline` continues past a 2. A backend worker
  reports skipped recordings with 3 (`WORKER_EXIT_ROWS_SKIPPED`), because argparse
  already exits with 2 on a usage error.

## CLI output

- Commands that create an output directory name it `{base_name}_{timestamp}/`
  and point the symlink `{base_name}/` at the newest one. Use the helpers in
  `besedy/core/paths.py` and `besedy/core/symlinks.py`.
- Take the timestamp from the upstream artifact (the catalog CSV or the
  `transcripts_<timestamp>/` directory), never from the clock, so everything from
  one run shares it. `export-transcripts` writes next to the transcripts instead.
- Symlinks are relative: absolute ones break when a data directory is mounted
  elsewhere. Check that the symlink can be created before starting the work.
- `--format json` writes one object to stdout:
  `{"name": "<command>", "status": "success|warning|error", "result": {...}}`.

## Adding a backend

1. Add the ID in `besedy/lib/backend_ids.py` and register it in
   `besedy/lib/workflow/config.py` and `runner.py`. Never write a backend name as
   a string elsewhere.
2. Run it through `besedy/lib/runtime/backend_runtime.py`.
3. Write `transcript.json` that matches
   [the schema](schemas/transcript.schema.json), with the canonical ID in
   `meta.backend`.

## Config

Importing a module must not need `besedy.toml`: keep config access lazy. Tests use
`set_config()` and `reset_config()`.

## Tests

- Files `test_<module>.py`, functions `test_<what>_<expected_behavior>`; shared
  fixtures in `tests/conftest.py` and `tests/helpers/`. Markers are described in
  `pytest.ini`.
- Browser tests sign in with `loginAs(page, "curator")`
  (`web/tests/e2e/helpers/auth.ts`), which writes a session to the test database.
  Only a test about signing in itself uses `signInWithMockOAuth`.
- A test that changes what belongs to one person, such as listening progress,
  makes its own user with `createUser` and removes it with `deleteUser`.

## Documentation

Document what the code cannot say: reasons, limits, outside systems, steps done
by hand. Update the existing page instead of adding a parallel one, and delete a
plan once it is done.
