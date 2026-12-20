"""Every writer of a catalog CSV waits for that file's rewrite lock.

`catalog add` appends, `catalog remove`/`clean` and `catalog merge --output`
replace the file; without one shared lock an append that opened the old file
lands in the unlinked copy a concurrent rewrite just replaced.
"""

from __future__ import annotations

import argparse
import csv
import fcntl
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from besedy.commands.catalog.merge import handle_merge
from besedy.lib.catalog import remover
from besedy.lib.catalog.manager import append_csv, catalog_fieldnames

HASH_CONTRACT = "pcm-s16le-16000hz-mono-sha256-v1"
COLUMNS = catalog_fieldnames()
KEEP = "a" * 64
GONE = "b" * 64
NEW = "c" * 64


def _row(value: str) -> dict[str, str]:
    return {
        "Hash": value,
        "Hash Algorithm": HASH_CONTRACT,
        "Full Path": f"/audio/{value[:4]}.wav",
        "added_at": "2026-01-01T00:00:00Z",
    }


def _write_csv(path: Path, hashes: list[str]) -> None:
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(_row(value) for value in hashes)


def _read_hashes(path: Path) -> list[str]:
    with path.open(newline="", encoding="utf-8") as handle:
        return [row["Hash"] for row in csv.DictReader(handle)]


@contextmanager
def _held_rewrite_lock(path: Path) -> Iterator[None]:
    with (path.parent / f".{path.name}.lock").open("a+") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _assert_waits_for_lock(path: Path, write: Callable[[], object]) -> None:
    before = _read_hashes(path)
    with _held_rewrite_lock(path):
        worker = threading.Thread(target=write)
        worker.start()
        time.sleep(0.3)
        assert worker.is_alive()
        assert _read_hashes(path) == before
    worker.join(timeout=5)
    assert not worker.is_alive()


def test_append_waits_for_the_rewrite_lock(tmp_path: Path) -> None:
    catalog = tmp_path / "audio_catalog_20260201_120000.csv"
    _write_csv(catalog, [KEEP])

    _assert_waits_for_lock(
        catalog,
        lambda: append_csv(catalog, [_row(NEW)], columns=COLUMNS, encoding="utf-8"),
    )

    assert _read_hashes(catalog) == [KEEP, NEW]


def test_catalog_rewrite_waits_for_the_rewrite_lock(tmp_path: Path) -> None:
    catalog = tmp_path / "audio_catalog_20260201_120000.csv"
    _write_csv(catalog, [KEEP, GONE])

    _assert_waits_for_lock(catalog, lambda: remover.remove_hashes_from_csv(catalog, {GONE}))

    assert _read_hashes(catalog) == [KEEP]


def test_in_place_merge_waits_for_the_rewrite_lock(tmp_path: Path) -> None:
    target = tmp_path / "audio_catalog_20260201_120000.csv"
    source = tmp_path / "incoming.csv"
    _write_csv(target, [KEEP])
    _write_csv(source, [NEW])
    args = argparse.Namespace(
        source1=target,
        source2=source,
        output=target,
        encoding="utf-8",
        hash_column=None,
        quiet=True,
    )

    _assert_waits_for_lock(target, lambda: handle_merge(args))

    assert _read_hashes(target) == [KEEP, NEW]


def test_merge_creates_a_missing_output_directory(tmp_path: Path) -> None:
    target = tmp_path / "audio_catalog_20260201_120000.csv"
    source = tmp_path / "incoming.csv"
    output = tmp_path / "new" / "dir" / "out.csv"
    _write_csv(target, [KEEP])
    _write_csv(source, [NEW])
    args = argparse.Namespace(
        source1=target,
        source2=source,
        output=output,
        encoding="utf-8",
        hash_column=None,
        quiet=True,
    )

    assert handle_merge(args) == 0
    assert _read_hashes(output) == [KEEP, NEW]


def test_overlapping_adds_recheck_hashes_and_duplicate_paths(tmp_path, monkeypatch):
    from besedy.commands.catalog import add
    from besedy.commands.catalog.file_processing import AddFilesResult
    from besedy.lib.catalog.manager import FileRecord

    catalog = tmp_path / "catalog.csv"
    _write_csv(catalog, [KEEP])
    alias = tmp_path / "current.csv"
    alias.symlink_to(catalog)
    source = tmp_path / "copy.wav"
    source.touch()
    args = argparse.Namespace(
        csv=alias,
        paths=[source],
        encoding="utf-8",
        no_audio_filter=True,
        skip_enrich=True,
        ffprobe_binary="ffprobe",
        ffprobe_timeout=10,
        dry_run=False,
        no_symlink=True,
        verbose=False,
    )

    def interleaved_scan(**kwargs):
        # The competing writer wins after our initial read, before commit.
        if NEW not in _read_hashes(catalog):
            append_csv(catalog, [_row(NEW)], columns=COLUMNS, encoding="utf-8")
        record = FileRecord(
            hash=NEW,
            filename=source.name,
            full_path=source,
            hash_file=source,
            exists=True,
            size_bytes=1,
            size_human="1 B",
            status="EXISTS",
            extension="wav",
        )
        return AddFilesResult([record], [], [], [])

    monkeypatch.setattr(add, "add_files_to_catalog", interleaved_scan)
    for _ in range(2):
        assert add.handle_add(args) == 0
    assert _read_hashes(catalog) == [KEEP, NEW]
    with (tmp_path / "catalog_duplicates.csv").open() as handle:
        (duplicate,) = csv.DictReader(handle)
    assert duplicate["Original Path"] == _row(NEW)["Full Path"]
    assert duplicate["Duplicate Path"] == str(source)

    # The catalog is ASCII-compatible, but duplicate reports always use UTF-8.
    args.encoding = "ascii"
    for filename in ("příliš.wav", "žluťoučký.wav"):
        source = tmp_path / filename
        source.touch()
        assert add.handle_add(args) == 0
    with (tmp_path / "catalog_duplicates.csv").open(encoding="utf-8") as handle:
        assert [Path(row["Duplicate Path"]).name for row in csv.DictReader(handle)] == [
            "copy.wav", "příliš.wav", "žluťoučký.wav"
        ]


def test_duplicate_only_scan_does_not_restore_removed_hash(tmp_path, monkeypatch):
    from besedy.commands.catalog import add
    from besedy.commands.catalog.file_processing import AddFilesResult
    from besedy.lib.catalog.manager import FileRecord

    catalog = tmp_path / "catalog.csv"
    _write_csv(catalog, [KEEP, GONE])
    source = tmp_path / "other.wav"
    source.touch()

    def scan(**kwargs):
        assert GONE in kwargs["existing_hashes"]
        remover.remove_hash_from_csv(catalog, GONE)
        record = FileRecord(
            hash=GONE,
            filename=source.name,
            full_path=source,
            hash_file=source,
            exists=True,
            size_bytes=1,
            size_human="1 B",
            status="EXISTS",
            extension="wav",
        )
        return AddFilesResult([], [record], [], [])

    monkeypatch.setattr(add, "add_files_to_catalog", scan)
    args = argparse.Namespace(
        csv=catalog,
        paths=[source],
        encoding="utf-8",
        no_audio_filter=True,
        skip_enrich=True,
        ffprobe_binary="ffprobe",
        ffprobe_timeout=10,
        dry_run=False,
        no_symlink=True,
        verbose=False,
    )
    assert add.handle_add(args) == 1
    assert _read_hashes(catalog) == [KEEP]
    assert not (tmp_path / "catalog_duplicates.csv").exists()
