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
from besedy.commands.catalog.ui import DUPLICATES_CSV_COLUMNS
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
                moved=False,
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
            moved=False,
            no_symlink=True,
            ffprobe_binary="ffprobe",
            ffprobe_timeout=10,
            verbose=False,
        )
        assert add_command.handle_add(args) == 0

        duplicates_csv = catalog.with_name(f"{catalog.stem}_duplicates.csv")
        with duplicates_csv.open(encoding="utf-8", newline="") as handle:
            assert [r["Duplicate Path"] for r in csv.DictReader(handle)] == [str(copy)]


class TestMovedSource:
    """A recording whose file is gone from its old path is pointed at the file found instead."""

    @pytest.fixture
    def library(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
        """A scanned folder with one recording that stays; a file's content is its hash."""

        def build_record(path: Path, scan_root: str = ""):  # type: ignore[no-untyped-def]
            return (
                FileRecord(
                    hash=path.read_text() * 64,
                    filename=path.name,
                    full_path=path,
                    hash_file=Path(f"{path}.audiohash"),
                    exists=True,
                    size_bytes=7,
                    size_human="7 B",
                    status="EXISTS",
                    extension="wav",
                    scan_root=scan_root,
                    title="Title from the file",
                ),
                None,
                None,
            )

        monkeypatch.setattr(file_processing, "build_record_for_file", build_record)
        monkeypatch.setattr(add_command, "build_record_for_file", build_record)
        library = tmp_path / "library"
        self._file(library / "other.wav", "b")
        return library

    @staticmethod
    def _file(path: Path, content: str) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return path

    @staticmethod
    def _catalog(tmp_path: Path, old_path: Path, scan_root: Path | str) -> Path:
        return TestMovedSource._catalog_of(tmp_path, {"a": (old_path, scan_root)})

    @staticmethod
    def _catalog_of(tmp_path: Path, sources: dict[str, tuple[Path, Path | str]]) -> Path:
        catalog = tmp_path / "audio_catalog_20260101_120000.csv"
        rows = [
            {
                **make_catalog_row(content * 64, str(path), str(scan_root)),
                "Hash Algorithm": AUDIO_HASH_ALGORITHM,
                "title": "Corrected title",
            }
            for content, (path, scan_root) in sources.items()
        ]
        for path in (catalog, catalog.with_name(f"{catalog.stem}_loudness.csv")):
            write_test_catalog(path, rows)
        return catalog

    @staticmethod
    def _duplicates(catalog: Path) -> Path:
        return catalog.with_name(f"{catalog.stem}_duplicates.csv")

    @staticmethod
    def _add(
        catalog: Path,
        *paths: Path,
        moved: bool = False,
        dry_run: bool = False,
        skip_enrich: bool = True,
    ) -> None:
        args = argparse.Namespace(
            csv=catalog,
            encoding="utf-8",
            paths=list(paths),
            skip_enrich=skip_enrich,
            no_audio_filter=True,
            dry_run=dry_run,
            moved=moved,
            no_symlink=True,
            ffprobe_binary="ffprobe",
            ffprobe_timeout=10,
            verbose=False,
        )
        assert add_command.handle_add(args) == 0

    @staticmethod
    def _row(csv_path: Path, content: str = "a") -> dict[str, str]:
        with csv_path.open(encoding="utf-8", newline="") as handle:
            (row,) = [row for row in csv.DictReader(handle) if row["Hash"] == content * 64]
        return row

    def _source(self, catalog: Path, content: str = "a") -> str:
        source = self._row(catalog, content)["Full Path"]
        loudness = catalog.with_name(f"{catalog.stem}_loudness.csv")
        assert self._row(loudness, content)["Full Path"] == source
        return source

    def test_the_row_follows_the_file_and_keeps_the_rest(
        self, tmp_path: Path, library: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        old_path = library / "inbox" / "talk.wav"
        catalog = self._catalog(tmp_path, old_path, library)
        new_path = self._file(library / "2026" / "renamed.wav", "a")
        before = self._row(catalog)

        self._add(catalog, library)

        assert self._row(catalog) == {
            **before,
            "Filename": "renamed.wav",
            "Full Path": str(new_path),
            "Size (bytes)": "7",
            "Size (human)": "7 B",
        }
        assert self._source(catalog) == str(new_path)
        assert not self._duplicates(catalog).exists()
        assert f"{old_path} -> {new_path}" in capsys.readouterr().out

        written = catalog.read_bytes()
        self._add(catalog, library)
        assert catalog.read_bytes() == written
        assert not self._duplicates(catalog).exists()

    def test_a_file_already_listed_as_duplicate_becomes_the_source(
        self, tmp_path: Path, library: Path
    ) -> None:
        """What an earlier version left behind: the moved file only in the duplicates CSV."""
        old_path = self._file(library / "talk.wav", "a")
        catalog = self._catalog(tmp_path, old_path, library)
        moved = self._file(library / "2026" / "talk.wav", "a")
        copy = self._file(library / "backup" / "talk.wav", "a")
        self._add(catalog, library)
        assert len(self._duplicates(catalog).read_text().splitlines()) == 3
        old_path.unlink()

        self._add(catalog, library)

        assert self._source(catalog) == str(moved)
        duplicate = self._row(self._duplicates(catalog))
        assert (duplicate["Original Path"], duplicate["Duplicate Path"]) == (str(moved), str(copy))

    def test_the_file_that_moved_is_preferred_to_a_known_copy(
        self, tmp_path: Path, library: Path
    ) -> None:
        old_path = self._file(library / "talk.wav", "a")
        catalog = self._catalog(tmp_path, old_path, library)
        copy = self._file(library / "backup" / "talk.wav", "a")
        self._add(catalog, library)
        moved = library / "moved.wav"
        old_path.rename(moved)

        self._add(catalog, library)

        assert self._source(catalog) == str(moved)
        duplicate = self._row(self._duplicates(catalog))
        assert (duplicate["Original Path"], duplicate["Duplicate Path"]) == (str(moved), str(copy))

    def test_renumbered_files_are_told_apart(self, tmp_path: Path, library: Path) -> None:
        part1 = self._file(library / "part1.wav", "a")
        part2 = self._file(library / "part2.wav", "c")
        catalog = self._catalog_of(tmp_path, {"a": (part1, library), "c": (part2, library)})
        part2.rename(library / "part3.wav")
        part1.rename(part2)

        self._add(catalog, library)

        assert self._source(catalog, "a") == str(part2)
        assert self._source(catalog, "c") == str(library / "part3.wav")
        assert not self._duplicates(catalog).exists()

    def test_renumbered_files_are_told_apart_after_one_was_added_alone(
        self, tmp_path: Path, library: Path
    ) -> None:
        first, second = library / "01.wav", library / "02.wav"
        catalog = self._catalog_of(tmp_path, {"a": (first, library), "c": (second, library)})
        self._file(first, "d")
        self._file(second, "a")
        third = self._file(library / "03.wav", "c")

        self._add(catalog, second)
        self._add(catalog, library)
        assert self._source(catalog, "c") == str(third)

        self._add(catalog, library)
        assert self._source(catalog, "a") == str(second)
        assert self._row(catalog, "d")["Full Path"] == str(first)
        assert len(self._duplicates(catalog).read_text().splitlines()) == 1

    @pytest.mark.parametrize("runs", ["one run", "a run for each folder"])
    def test_a_name_that_was_used_again_does_not_hide_the_move(
        self, tmp_path: Path, library: Path, capsys: pytest.CaptureFixture[str], runs: str
    ) -> None:
        recorder = tmp_path / "recorder"
        name = self._file(recorder / "REC001.wav", "c")
        catalog = self._catalog(tmp_path, name, recorder)
        moved = self._file(library / "talk.wav", "a")

        if runs == "one run":
            self._add(catalog, recorder, library)
        else:
            self._add(catalog, recorder)
            assert self._source(catalog) == str(name)
            report = capsys.readouterr().out
            assert f"its path holds another recording now:\n  {'a' * 16}... {name}" in report
            self._add(catalog, library)

        assert self._source(catalog) == str(moved)
        assert self._row(catalog, "c")["Full Path"] == str(name)
        assert "holds another recording now" not in capsys.readouterr().out
        assert not self._duplicates(catalog).exists()

    def test_a_name_that_was_used_again_does_not_hide_a_listed_copy(
        self, tmp_path: Path, library: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        name = self._file(tmp_path / "recorder" / "REC001.wav", "a")
        catalog = self._catalog(tmp_path, name, name.parent)
        copy = self._file(library / "talk.wav", "a")
        self._add(catalog, library)
        assert self._row(self._duplicates(catalog))["Duplicate Path"] == str(copy)
        self._file(name, "c")

        self._add(catalog, name.parent, library)

        assert self._source(catalog) == str(copy)
        assert self._row(catalog, "c")["Full Path"] == str(name)
        assert "holds another recording now" not in capsys.readouterr().out
        assert len(self._duplicates(catalog).read_text().splitlines()) == 1

    def test_a_listed_copy_is_not_read_for_its_metadata_again(
        self, tmp_path: Path, library: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        probed: list[str] = []
        for module in (add_command, file_processing):
            monkeypatch.setattr(module, "check_ffprobe", lambda _binary: True)
        monkeypatch.setattr(
            file_processing,
            "enrich_basic_records",
            lambda records, **_kwargs: probed.extend(record.filename for record in records),
        )
        source = self._file(library / "talk.wav", "a")
        catalog = self._catalog(tmp_path, source, library)
        self._file(library / "backup" / "copy.wav", "a")

        self._add(catalog, library, library / "backup", skip_enrich=False)
        assert sorted(probed) == ["copy.wav", "other.wav"]
        duplicates = self._duplicates(catalog).read_bytes()

        self._add(catalog, library, library / "backup", skip_enrich=False)
        assert sorted(probed) == ["copy.wav", "other.wav"]
        assert self._duplicates(catalog).read_bytes() == duplicates

    @pytest.mark.parametrize("source", ["moved", "new"])
    def test_a_new_source_is_no_longer_listed_as_another_recordings_copy(
        self, tmp_path: Path, library: Path, source: str
    ) -> None:
        talk = self._file(library / "01.wav", "a")
        lecture = self._file(library / "02.wav", "c")
        catalog = self._catalog_of(tmp_path, {"a": (talk, library), "c": (lecture, library)})
        copy = self._file(library / "01b.wav", "a")
        self._add(catalog, library)
        assert self._row(self._duplicates(catalog))["Duplicate Path"] == str(copy)
        if source == "moved":
            lecture.replace(copy)
        else:
            self._file(copy, "d")

        self._add(catalog, library)

        assert self._row(catalog, "c" if source == "moved" else "d")["Full Path"] == str(copy)
        assert len(self._duplicates(catalog).read_text().splitlines()) == 1

    def test_the_wider_scan_root_is_kept(self, tmp_path: Path, library: Path) -> None:
        """Naming the new folder, or the file, must not narrow what later runs scan."""
        catalog = self._catalog(tmp_path, library / "talk.wav", library)
        new_path = self._file(library / "2026" / "talk.wav", "a")

        self._add(catalog, new_path)

        assert self._source(catalog) == str(new_path)
        assert self._row(catalog)["Scan Root"] == str(library)

    @pytest.mark.parametrize("still_scanned", [False, True])
    def test_a_folder_that_is_no_longer_scanned_is_named(
        self,
        tmp_path: Path,
        library: Path,
        capsys: pytest.CaptureFixture[str],
        still_scanned: bool,
    ) -> None:
        inbox = (library if still_scanned else tmp_path) / "inbox"
        self._file(inbox / "talk.wav.audiohash", "left behind")
        catalog = self._catalog(tmp_path, inbox / "talk.wav", inbox)
        self._file(library / "2026" / "talk.wav", "a")

        self._add(catalog, library)

        assert self._row(catalog)["Scan Root"] == str(library)
        note = f"without a folder no longer scans {inbox}"
        assert (note in capsys.readouterr().out) is not still_scanned

    def test_the_second_run_with_moved_still_prefers_the_file_that_moved(
        self, tmp_path: Path, library: Path
    ) -> None:
        drive = tmp_path / "drive"
        catalog = self._catalog(tmp_path, drive / "talk.wav", drive)
        backup = self._file(library / "backup" / "talk.wav", "a")
        with self._duplicates(catalog).open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=DUPLICATES_CSV_COLUMNS)
            writer.writeheader()
            writer.writerow(
                {
                    "Hash": "a" * 64,
                    "Original Path": str(drive / "talk.wav"),
                    "Duplicate Path": str(backup),
                    "added_at": "2026-01-01T00:00:00Z",
                }
            )
        new_path = self._file(library / "new" / "talk.wav", "a")

        self._add(catalog, library)
        self._add(catalog, library, moved=True)

        assert self._source(catalog) == str(new_path)
        assert self._row(self._duplicates(catalog))["Duplicate Path"] == str(backup)

    @pytest.mark.parametrize("old_folder", ["missing", "empty"])
    @pytest.mark.parametrize("scan_root", ["recorded", "blank"])
    def test_an_old_folder_that_may_be_unmounted_needs_moved(
        self,
        tmp_path: Path,
        library: Path,
        capsys: pytest.CaptureFixture[str],
        old_folder: str,
        scan_root: str,
    ) -> None:
        drive = tmp_path / "drive"
        if old_folder == "empty":
            drive.mkdir()
        old_path = drive / "talk.wav"
        catalog = self._catalog(tmp_path, old_path, drive if scan_root == "recorded" else "")
        copy = self._file(library / "2026" / "talk.wav", "a")

        # The note comes on every run, not only while the copy is new. Nested folders
        # find the file twice.
        for _ in range(2):
            self._add(catalog, library, copy.parent)
            assert self._source(catalog) == str(old_path)
            assert self._row(self._duplicates(catalog))["Duplicate Path"] == str(copy)
            report = capsys.readouterr().out
            assert "run this again with --moved" in report
            assert f"{drive} (1)" in report

        self._add(catalog, library, moved=True)
        assert ("no longer scans" in capsys.readouterr().out) is (
            (old_folder, scan_root) == ("empty", "recorded")
        )
        assert self._source(catalog) == str(copy)
        assert self._row(catalog)["Scan Root"] == str(library)
        assert len(self._duplicates(catalog).read_text().splitlines()) == 1

    def test_dry_run_only_reports(
        self, tmp_path: Path, library: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        catalog = self._catalog(tmp_path, library / "talk.wav", library)
        new_path = self._file(library / "2026" / "talk.wav", "a")
        before = {path: path.read_bytes() for path in tmp_path.glob("*.csv")}

        self._add(catalog, library, dry_run=True)

        assert {path: path.read_bytes() for path in tmp_path.glob("*.csv")} == before
        report = capsys.readouterr().out
        assert "Paths to update:" in report
        assert str(new_path) in report

    def test_a_copy_of_an_existing_source_stays_a_duplicate(
        self, tmp_path: Path, library: Path
    ) -> None:
        old_path = self._file(library / "talk.wav", "a")
        catalog = self._catalog(tmp_path, old_path, library)
        self._file(library / "copy.wav", "a")

        self._add(catalog, library, moved=True)

        assert self._source(catalog) == str(old_path)
        assert self._row(self._duplicates(catalog))["Original Path"] == str(old_path)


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
            moved=False,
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
