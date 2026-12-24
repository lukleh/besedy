"""Tests for catalog add command Scan Root handling.

These tests verify the behavior when `catalog add` is run without explicit paths,
using unique Scan Root values from the existing catalog.
"""

from __future__ import annotations

import argparse
import csv
from pathlib import Path

import pytest

from besedy.commands.catalog import add as add_command
from besedy.commands.catalog import create as create_command
from besedy.commands.catalog import file_processing
from besedy.commands.catalog.file_processing import AddFilesResult
from besedy.lib.catalog.manager import (
    AUDIO_HASH_ALGORITHM,
    FileRecord,
    catalog_fieldnames,
)


def make_catalog_row(
    hash_value: str,
    full_path: str,
    scan_root: str = "",
) -> dict[str, str]:
    """Create a catalog row dict for testing."""
    return {
        "Hash": hash_value,
        "Filename": Path(full_path).name,
        "Size (bytes)": "1000",
        "Size (human)": "1.0 KB",
        "Full Path": full_path,
        "Scan Root": scan_root,
        "Status": "EXISTS",
        "Duration": "",
        "added_at": "2025-12-31T12:00:00Z",
        "album": "",
        "artist": "",
        "comment": "",
        "date": "",
        "encoded_by": "",
        "encoder": "",
        "genre": "",
        "title": "",
        "track": "",
    }


def write_test_catalog(
    path: Path,
    rows: list[dict[str, str]],
) -> None:
    """Write a test catalog CSV."""
    columns = catalog_fieldnames(include_quality=False)
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=columns, quoting=csv.QUOTE_MINIMAL)
        writer.writeheader()
        for row in rows:
            writer.writerow({col: row.get(col, "") for col in columns})


class TestAddWithoutPaths:
    """`catalog add` with no paths re-scans the catalog's own Scan Roots."""

    @staticmethod
    def _add(catalog: Path) -> int:
        return add_command.handle_add(
            argparse.Namespace(
                csv=catalog,
                encoding="utf-8",
                paths=[],
                skip_enrich=True,
                no_audio_filter=True,
                dry_run=False,
                no_symlink=True,
                ffprobe_binary="ffprobe",
                ffprobe_timeout=10,
                verbose=False,
            )
        )

    @staticmethod
    def _catalog(tmp_path: Path, scan_roots: list[str]) -> Path:
        catalog = tmp_path / "audio_catalog_20260101_120000.csv"
        write_test_catalog(
            catalog,
            [
                {
                    **make_catalog_row(f"{index:064x}", f"/gone/{index}.wav", scan_root),
                    "Hash Algorithm": AUDIO_HASH_ALGORITHM,
                }
                for index, scan_root in enumerate(scan_roots)
            ],
        )
        return catalog

    def test_new_files_are_added_under_their_own_root(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        roots = [tmp_path / "first", tmp_path / "second"]
        for index, root in enumerate(roots):
            root.mkdir()
            (root / f"new-{index}.wav").write_bytes(b"x")
        missing = tmp_path / "unplugged"
        monkeypatch.setattr(
            file_processing,
            "build_record_for_file",
            lambda path, scan_root: (
                FileRecord(
                    hash=path.stem[-1] * 63 + "f",
                    filename=path.name,
                    full_path=path,
                    hash_file=Path(f"{path}.audiohash"),
                    exists=True,
                    size_bytes=1,
                    size_human="1 B",
                    status="EXISTS",
                    extension="wav",
                    scan_root=scan_root,
                ),
                None,
                None,
            ),
        )
        # The first root twice, one row without a root, one root that is gone.
        catalog = self._catalog(
            tmp_path, [str(roots[0]), str(roots[0]), "  ", str(roots[1]), str(missing)]
        )

        assert self._add(catalog) == 0

        with catalog.open(encoding="utf-8", newline="") as handle:
            added = {
                row["Filename"]: row["Scan Root"]
                for row in csv.DictReader(handle)
                if row["Filename"].startswith("new-")
            }
        assert added == {"new-0.wav": str(roots[0]), "new-1.wav": str(roots[1])}
        assert f"Scan root not found, skipping: {missing}" in capsys.readouterr().out

    @pytest.mark.parametrize(
        ("scan_root", "message"),
        [("", "No 'Scan Root' values found"), ("/nonexistent/root", "None of the scan roots exist")],
    )
    def test_nothing_to_scan_is_an_error(
        self,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        scan_root: str,
        message: str,
    ) -> None:
        assert self._add(self._catalog(tmp_path, [scan_root])) == 1
        assert message in capsys.readouterr().err


class TestCrossRootDuplicateHandling:
    """Tests for handling duplicates across different scan roots."""

    def test_nested_scan_roots_write_a_duplicate_once(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A copy under both /rec and /rec/new gives one duplicates row."""
        root = tmp_path / "rec"
        nested = root / "new"
        nested.mkdir(parents=True)
        original = root / "talk.wav"
        copy = nested / "talk-copy.wav"
        for path in (original, copy):
            path.write_bytes(b"x")
        monkeypatch.setattr(
            file_processing,
            "build_record_for_file",
            lambda path, scan_root: (
                FileRecord(
                    hash="a" * 64,
                    filename=path.name,
                    full_path=path,
                    hash_file=Path(f"{path}.audiohash"),
                    exists=True,
                    size_bytes=1,
                    size_human="1 B",
                    status="EXISTS",
                    extension="wav",
                    scan_root=scan_root,
                ),
                None,
                None,
            ),
        )
        catalog = tmp_path / "audio_catalog_20260101_120000.csv"
        row = make_catalog_row("a" * 64, str(original), str(root))
        write_test_catalog(catalog, [{**row, "Hash Algorithm": AUDIO_HASH_ALGORITHM}])

        args = argparse.Namespace(
            csv=catalog,
            encoding="utf-8",
            paths=[root, nested],
            skip_enrich=True,
            no_audio_filter=True,
            dry_run=False,
            no_symlink=True,
            ffprobe_binary="ffprobe",
            ffprobe_timeout=10,
            verbose=False,
        )
        assert add_command.handle_add(args) == 0

        duplicates_csv = catalog.with_name(f"{catalog.stem}_duplicates.csv")
        with duplicates_csv.open(encoding="utf-8", newline="") as handle:
            assert [r["Duplicate Path"] for r in csv.DictReader(handle)] == [str(copy)]


class TestScanRootStoredResolved:
    """A relative scan path is stored as an absolute Scan Root."""

    @staticmethod
    def _capture_scan_root(monkeypatch: pytest.MonkeyPatch, module) -> list[str]:
        seen: list[str] = []

        def fake_add_files_to_catalog(**kwargs):
            seen.append(kwargs["scan_root"])
            return AddFilesResult(
                new_records=[], duplicate_records=[], errors=[], sidecar_warnings=[]
            )

        monkeypatch.setattr(module, "add_files_to_catalog", fake_add_files_to_catalog)
        return seen

    def test_add_stores_absolute_scan_root(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        library = tmp_path / "library"
        library.mkdir()
        (library / "talk.wav").write_bytes(b"x")
        catalog = tmp_path / "audio_catalog_20260101_120000.csv"
        with catalog.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=catalog_fieldnames())
            writer.writeheader()
            writer.writerow(
                {"Hash": "a" * 64, "Hash Algorithm": AUDIO_HASH_ALGORITHM, "Full Path": "/a.wav", "added_at": "2026-01-01T00:00:00Z"}
            )
        seen = self._capture_scan_root(monkeypatch, add_command)
        monkeypatch.chdir(tmp_path)

        args = argparse.Namespace(
            csv=catalog,
            encoding="utf-8",
            paths=[Path("library")],
            skip_enrich=True,
            no_audio_filter=True,
            dry_run=False,
            no_symlink=True,
            ffprobe_binary="ffprobe",
            ffprobe_timeout=10,
            verbose=False,
        )
        assert add_command.handle_add(args) == 0

        assert seen == [str(library.resolve())]

    def test_create_stores_absolute_scan_root(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        library = tmp_path / "library"
        library.mkdir()
        (library / "talk.wav").write_bytes(b"x")
        seen = self._capture_scan_root(monkeypatch, create_command)
        monkeypatch.setattr(create_command, "check_ffprobe", lambda _binary: True)
        monkeypatch.chdir(tmp_path)

        args = argparse.Namespace(
            directory=Path("library"),
            output=tmp_path / "audio_catalog_20260101_120000.csv",
            no_color=True,
            no_audio_filter=True,
            no_symlink=True,
            ffprobe_binary="ffprobe",
            ffprobe_timeout=10,
        )
        assert create_command.handle_create(args) == 0

        assert seen == [str(library.resolve())]
