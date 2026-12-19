"""Stable, content-checked inputs for catalog workers."""

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory

from besedy.lib.catalog.manager import audio_content_sha256sum


@contextmanager
def verified_source(source: Path, expected_hash: str, ffmpeg_binary: str) -> Iterator[Path]:
    """Decode only the private copy we checked, even if the source path changes."""
    with TemporaryDirectory(prefix="besedy-source-") as directory:
        snapshot = Path(directory) / f"source{source.suffix}"
        copyfile(source, snapshot)
        actual = audio_content_sha256sum(snapshot, ffmpeg_binary=ffmpeg_binary)
        if actual is None:
            raise ValueError(f"cannot decode {source} to verify audio hash {expected_hash}")
        if actual != expected_hash.lower():
            raise ValueError(
                f"audio hash mismatch for {source}: expected {expected_hash}, found {actual}. "
                "Restore the cataloged source or ingest the replacement."
            )
        yield snapshot
