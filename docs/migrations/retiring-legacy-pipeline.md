# Retire obsolete pipeline inputs

Commands read only the current file formats, and nothing converts an old file on its own.
Work in a maintenance window with ingest stopped, and back up each file first.

- **Old catalogs:** create them again from the source audio with `catalog create`. Never
  relabel an old hash as a decoded-audio hash.
- **Archive manifests without AAC columns:** they cannot be created again. Use
  `uv run python -m scripts.migrate_archive_manifest <file>`, first without `--apply` to
  review the plan, then with `--apply`, then
  `just catalog archive --csv <loudness file> --backfill-aac`. Keep the backup until both
  are checked.
- **Joined manifests without hashes or order:** recover those values only from the audio
  and proven provenance, never from paths or row positions. Otherwise retire the file.
- **`transcript_original.json`:** renaming is not enough; convert it to the current schema.
- **Transcript directories without a language:** see
  [Renaming a transcript backend key](renaming-a-transcript-backend-key.md).
- **Old recordings lists:** wrap the hashes in `{"version": 1, "audio_hashes": [...]}`.

## Retiring files

`uv run python -m scripts.retire_legacy_pipeline --help` moves obsolete CSV files away,
drops outdated hash sidecars and removes a retired setting. It changes nothing without
`--apply`; review its plan first.

For CSV files it needs a list of everything still in use. Collect every path from the
database and the configuration and translate container paths to host paths. List concrete
files and active generations, not whole storage roots, which would protect everything.
