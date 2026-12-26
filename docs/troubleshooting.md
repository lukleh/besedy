# Troubleshooting

## JSON file is not valid UTF-8

**Symptom:** `ValueError: <path> is not valid UTF-8 (byte offset N): ...`

**Cause:** The file was written in another encoding (for example ISO-8859-1)
or is not JSON at all (for example a macOS `._*` resource-fork file).
`load_json_utf8()` reads strict UTF-8 and refuses such files rather
than dropping the bytes it cannot decode.

**Fix:** Check the file with `file -i <path>`. Regenerate it, or convert it
once with `iconv -f <encoding> -t UTF-8` if you know its encoding. Delete
stray `._*` files.

## ffmpeg cannot reproduce the pinned audio hashes

**Symptom:** `catalog create`, `add`, `hash` or `join` exits 1 with this on
stderr and writes no rows. An admin upload fails the same way, except that the
ingest worker raises `HashDecoderMismatchError` from its duplicate check rather
than printing it: the message becomes the intake's error in the web admin.

```text
Error: /opt/homebrew/Cellar/ffmpeg/9.0.2/bin/ffmpeg does not reproduce the pinned audio hashes of 8/8 fixtures (talk_44100hz_stereo_vbr_cover.mp3, talk_48000hz_mono.mp3, ...), so it would give catalog audio different identities than the known-good builds. Use a build listed in .../besedy/lib/catalog/audio_hash_fixtures/README.md, or set BESEDY_SKIP_HASH_DECODER_CHECK=1 for a throwaway catalog that never meets real ones.
```

**Cause:** This ffmpeg decodes or resamples differently from the builds that wrote
the catalog, so it would give a recording a different identity (see
[Audio identity](architecture.md#1-audio-identity)). Homebrew ffmpeg 9.0.2 on
Apple Silicon misses all eight fixtures; a build that changes one codec may miss
only that one.

**Fix:** Identify the binary first with `command -v ffmpeg` and
`ffmpeg -version`, then put a known-good build ahead of it on `PATH` (`catalog
join` also takes `--ffmpeg-binary`) and re-run. The README in `besedy/lib/catalog/audio_hash_fixtures/`
lists the known-good builds and how to check a candidate; check one
before it replaces a working build on a host that writes catalog hashes, not
after:

```bash
PATH=/dir/with/candidate:$PATH uv run pytest tests/test_audio_content_hash.py -k pinned -q
```

The ingest worker does not see your shell: it resolves `ffmpeg` from the
`PATH` in its own environment file (`~/.config/lukleh/besedy/ingest-worker.env`,
see `docs/web/recording-ingest.md`). Fix the path there and restart it
(`systemctl --user restart besedy-ingest-worker`, or restart
`just ingest-worker-run` in development); a worker started earlier keeps the
old binary until then.

Do not set `BESEDY_SKIP_HASH_DECODER_CHECK=1` on a host that meets a real
catalog; it is for throwaway catalogs and the test suite. A build that cannot be
matched means the hash algorithm needs a new version and a rehash decision, not
a bypass.

## Transcripts of one recording disagree, or repeat themselves

Poor audio or unusual speech makes a model loop. Compare the backends and look
for repetition:

```bash
just analyze compare --hash <hash>
just analyze repetition --hash <hash>
```

## Backend problems

See [backends.md](backends.md#troubleshooting).
