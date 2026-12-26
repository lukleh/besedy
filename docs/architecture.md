# Architecture & Design Decisions

Why the pipeline works the way it does. Decisions with a recorded context and
alternatives are in the [Architecture Decision Records](adr/README.md); the
on-disk contracts are in [data-model.md](data-model.md).

`besedy/cli/` assembles the parsers, `besedy/commands/` holds the command logic,
`besedy/lib/` the reusable code, and `besedy/workflows/` the scripts that run one
backend inside its container.

## 1. Audio identity

Every recording is identified by SHA-256 over decoded 16 kHz mono signed 16-bit
PCM (`pcm-s16le-16000hz-mono-sha256-v1`). The same audio under another name,
path or tag deduplicates, and all artifacts correlate by hash. Changing
container-only metadata does not change the hash.

- A source ffmpeg cannot decode is reported as an error and gets no row. No
  other identity algorithm is ever substituted.
- Catalogs without `Hash Algorithm` cannot be extended or merged; recreate them
  from the source audio.
- A change of decoder or resampling contract needs a new algorithm version and a
  plan for the existing hashes.
- Treat cataloged originals as immutable. If a source might have changed, run
  `just catalog hash --no-sidecar /path/to/recording` and compare the result with
  its catalog `Hash`.

**Decoder build.** Lossy decoders and the resampler are not bit-exact across
ffmpeg builds, so a host that writes catalog hashes pins its ffmpeg. Before an
ffmpeg hashes anything it must reproduce the pinned hashes of the fixtures in
`besedy/lib/catalog/audio_hash_fixtures/`, or the command stops. Check a
candidate build before it replaces a working one; the
[fixtures' README](../besedy/lib/catalog/audio_hash_fixtures/README.md) lists the
known-good builds and how to check one. If a build fails, see
[troubleshooting](troubleshooting.md#ffmpeg-cannot-reproduce-the-pinned-audio-hashes).
`catalog join` hashes with its `--ffmpeg-binary`, so that must be a known-good
build too.

## 2. Stage first, then process

Audio is staged once as 16 kHz mono WAV, and every backend reads that file. It
costs disk space, but backends and parameter sweeps run without normalizing
again, the runners can assume one input format, and the staged file can be
inspected.

## 3. Loudness

Staged audio is normalized to -16 LUFS (EBU R128), acceptable range -20 to -12:
ASR models do better with consistent loudness.

- Loudness is measured on the mono mix, because everything published is mono.
  Measuring the stereo source and mixing down afterwards left recordings 3-4 dB
  under target.
- Clipping happens per channel, so the source channels' true peak decides whether
  `adeclip` runs before the mix.
- Measurements carry a `loudness_contract` marker. Rows without the current one
  count as unmeasured: `catalog loudness` measures them again and staging skips
  them (exit status 2). After deploying a changed marker, run `catalog loudness`
  on the host before the next upload. Otherwise that upload's pipeline run
  measures the whole catalog while it holds the catalog lock.
- A skipped overwrite keeps the old WAV but leaves the row out of the new
  manifest, so a recording whose requested conversion did not run is not
  transcribed.

## 4. Timestamp-aligned artifacts

Outputs of one run share the timestamp of the catalog they came from
(`audio_catalog_<TS>.csv`, `transcripts_<TS>/`), so it is clear which catalog
produced which transcripts and several runs can coexist. See
[patterns.md](patterns.md#cli-output).

## 5. One transcript schema

Every backend writes the same `transcript.json`, so analysis, search and the web
app have no logic per backend. Backend-specific output that does not fit the
schema is lost in conversion.

## 6. Full audio-hash directories

Artifacts live under
`<workflow>/<output-component>/<audio_hash>/`, where the last directory is the
full 64-character SHA-256. Some commands accept short prefixes, but a prefix is never
a stored identity. The output component carries the language (`@lang-cs`,
`@lang-auto`), so transcripts made with different settings never mix.

## 7. Speaker ID scope

`SPEAKER_01` is unique only within one recording: diarization cannot tell
speakers apart across recordings. Matching across recordings is a separate
clustering step.

## 8. Listening copies

`catalog archive` writes mono Opus in WebM. `run-pipeline` uses the `medium`
preset (48 kbps); the command alone defaults to `low` (32 kbps), which IETF
MUSHRA tests rate as almost transparent for fullband speech. The `voip` mode suits
noisy discussion rooms but removes content under 80 Hz, so music needs a higher
preset.

Each archive also gets an AAC-in-MP4 copy, because iOS Safari loads a WebM file
whole into its GPU process instead of streaming it, which fails for recordings of
several hours. The copy is encoded from the same decoded source, not from the
Opus file, so both share one timeline. The measurements behind its bitrate are in
issue #291 and in `besedy/commands/catalog/archive.py`.

- `catalog archive --backfill-aac` adds missing copies and can run alongside uploads.
- Each file is checked and then renamed into place, and the manifest is updated
  last. This is not one transaction: a crash in between can leave valid files
  with outdated manifest values. `catalog archive --overwrite` refreshes both
  files and the manifest.
