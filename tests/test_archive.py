"""Tests for the archive command module."""

from __future__ import annotations

import csv
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

from besedy.commands.catalog import archive as archive_module
from besedy.commands.catalog.archive import (
    M4A_VBR_MODES,
    OPUS_BITRATES,
    OPUS_SUPPORTED_RATES,
    ArchivedManifestWriter,
    ArchiveRequest,
    ArchiveSkippedEntry,
    CompressedEntry,
    aac_vbr_mode,
    compress_audio_file,
    compute_output_path,
    handle_archive,
    load_archived_hashes,
    nearest_opus_sample_rate,
    update_manifest_rows,
)
from besedy.lib.audio.processing import LOUDNESS_CONTRACT
from besedy.lib.workflow.common import EXIT_ROWS_SKIPPED, CsvAudioRow


class TestNearestOpusSampleRate:
    """Tests for Opus sample rate rounding."""

    def test_exact_supported_rates_unchanged(self):
        """Exact Opus-supported rates should remain unchanged."""
        for rate in OPUS_SUPPORTED_RATES:
            assert nearest_opus_sample_rate(rate) == rate

    def test_44100_caps_at_24000(self):
        """44.1kHz (CD quality) should cap at 24kHz for speech."""
        assert nearest_opus_sample_rate(44100) == 24000

    def test_22050_rounds_to_24000(self):
        """22.05kHz should round to 24kHz."""
        assert nearest_opus_sample_rate(22050) == 24000

    def test_11025_rounds_to_12000(self):
        """11.025kHz should round to 12kHz."""
        assert nearest_opus_sample_rate(11025) == 12000

    def test_high_rates_cap_at_24000(self):
        """Rates above 24kHz should cap at 24kHz for speech."""
        assert nearest_opus_sample_rate(48000) == 24000
        assert nearest_opus_sample_rate(96000) == 24000
        assert nearest_opus_sample_rate(192000) == 24000

    def test_very_low_rates_floor_at_8000(self):
        """Very low rates should floor at 8kHz."""
        assert nearest_opus_sample_rate(4000) == 8000
        assert nearest_opus_sample_rate(6000) == 8000

    def test_boundary_cases(self):
        """Test boundary values between supported rates."""
        # Between 8000 and 12000 - boundary at 10000
        assert nearest_opus_sample_rate(9000) == 8000
        assert nearest_opus_sample_rate(11000) == 12000

        # Between 12000 and 16000 - boundary at 14000
        assert nearest_opus_sample_rate(13000) == 12000
        assert nearest_opus_sample_rate(15000) == 16000

        # Between 16000 and 24000 - boundary at 20000
        assert nearest_opus_sample_rate(18000) == 16000
        assert nearest_opus_sample_rate(22000) == 24000

        # Above 24000 - caps at 24000 for speech
        assert nearest_opus_sample_rate(30000) == 24000
        assert nearest_opus_sample_rate(40000) == 24000


class TestComputeOutputPath:
    """Tests for output path computation."""

    def test_preserves_directory_structure(self):
        """Output path should preserve source directory structure with hash suffix."""
        source = Path("/data/podcasts/2024/episode1.mp3")
        output_dir = Path("/archive")
        audio_hash = "abc12345def67890"
        result = compute_output_path(source, "/data", output_dir, ".webm", audio_hash)

        # Hash suffix (first 8 chars) is added to filename
        assert result == Path("/archive/podcasts/2024/episode1_abc12345.webm")

    def test_changes_extension(self):
        """Output should have the new extension."""
        source = Path("/audio/file.mp3")
        output_dir = Path("/out")
        audio_hash = "abc12345def67890"

        webm_result = compute_output_path(source, "/audio", output_dir, ".webm", audio_hash)
        assert webm_result.suffix == ".webm"

        m4a_result = compute_output_path(source, "/audio", output_dir, ".m4a", audio_hash)
        assert m4a_result.suffix == ".m4a"

    def test_handles_deep_paths(self):
        """Should handle deeply nested paths."""
        source = Path("/a/b/c/d/e/f/file.wav")
        output_dir = Path("/out")
        audio_hash = "abc12345def67890"
        result = compute_output_path(source, "/a", output_dir, ".webm", audio_hash)

        assert result == Path("/out/b/c/d/e/f/file_abc12345.webm")

    def test_handles_spaces_in_path(self):
        """Should handle paths with spaces."""
        source = Path("/my files/podcast episodes/episode 1.mp3")
        output_dir = Path("/archive")
        audio_hash = "abc12345def67890"
        result = compute_output_path(source, "/my files", output_dir, ".webm", audio_hash)

        assert result == Path("/archive/podcast episodes/episode 1_abc12345.webm")
        assert "podcast episodes" in str(result)
        assert result.name == "episode 1_abc12345.webm"

    def test_each_row_uses_its_own_scan_root(self):
        """Files from unrelated roots never pick up the other root's path."""
        output_dir = Path("/archive")
        scanned = compute_output_path(
            Path("/mnt/data/Besedy/Talks 2025/talk.mp3"),
            "/mnt/data/Besedy",
            output_dir,
            ".webm",
            "aaaaaaaa11111111",
        )
        uploaded = compute_output_path(
            Path("/srv/uploads/cat/accepted/intake1/upload.m4a"),
            "/srv/uploads/cat/accepted/intake1",
            output_dir,
            ".webm",
            "bbbbbbbb22222222",
        )

        assert scanned == Path("/archive/Talks 2025/talk_aaaaaaaa.webm")
        assert uploaded == Path("/archive/upload_bbbbbbbb.webm")
        assert "srv" not in scanned.parts and "uploads" not in scanned.parts
        assert "mnt" not in uploaded.parts and "Besedy" not in uploaded.parts

    @pytest.mark.parametrize("scan_root", [None, "", "/somewhere/else"])
    def test_falls_back_to_file_name(self, scan_root):
        """No Scan Root, or a source outside it, lands directly under output_dir."""
        result = compute_output_path(
            Path("/data/folder/file.mp3"), scan_root, Path("/out"), ".webm", "abc12345def67890"
        )

        assert result == Path("/out/file_abc12345.webm")

    def test_scan_root_equal_to_file_uses_file_name(self):
        """A single-file `catalog add` stores the file itself as its Scan Root."""
        result = compute_output_path(
            Path("/data/file.mp3"), "/data/file.mp3", Path("/out"), ".webm", "abc12345def67890"
        )

        assert result == Path("/out/file_abc12345.webm")


class TestArchivedManifestWriter:
    """Tests for the CSV manifest writer."""

    def test_writes_header(self):
        """Manifest should have correct header row."""
        with tempfile.NamedTemporaryFile(mode="w", suffix=".csv", delete=False) as f:
            path = Path(f.name)

        try:
            writer = ArchivedManifestWriter(path)
            writer.close()

            with open(path, "r", encoding="utf-8") as f:
                reader = csv.reader(f)
                header = next(reader)

            expected = [
                "Hash",
                "Original Path",
                "Compressed Path",
                "Format",
                "Bitrate (kbps)",
                "Original Size (bytes)",
                "Compressed Size (bytes)",
                "Compression Ratio",
                "Duration",
                "added_at",
                "Compressed AAC Path",
                "Compressed AAC Size (bytes)",
                "Compressed AAC Bitrate (kbps)",
            ]
            assert header == expected
        finally:
            path.unlink(missing_ok=True)

    def test_writes_entry(self):
        """Should write entry data correctly."""
        with tempfile.NamedTemporaryFile(mode="w", suffix=".csv", delete=False) as f:
            path = Path(f.name)

        try:
            writer = ArchivedManifestWriter(path)

            entry = CompressedEntry(
                audio_hash="abc123",
                source=Path("/src/file.mp3"),
                compressed=Path("/out/file.webm"),
                format="opus",
                bitrate_kbps=48,
                source_size_bytes=1000000,
                compressed_size_bytes=500000,
                compression_ratio=2.0,
                duration_seconds=3661,  # 1:01:01
            )
            writer.write_entry(entry)
            writer.close()

            with open(path, "r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                row = next(reader)

            assert row["Hash"] == "abc123"
            assert row["Original Path"] == "/src/file.mp3"
            assert row["Compressed Path"] == "/out/file.webm"
            assert row["Format"] == "opus"
            assert row["Bitrate (kbps)"] == "48"
            assert row["Original Size (bytes)"] == "1000000"
            assert row["Compressed Size (bytes)"] == "500000"
            assert row["Compression Ratio"] == "2.0"
            assert row["Duration"] == "01:01:01"
        finally:
            path.unlink(missing_ok=True)


def test_resume_recognizes_m4a_primary(tmp_path: Path) -> None:
    primary = tmp_path / "talk.m4a"
    size = primary.write_bytes(b"\x00\x00\x00\x10ftypM4A \x00\x00\x00\x00")
    row = {
        "Compressed Path": str(primary),
        "Compressed Size (bytes)": str(size),
        "Format": "m4a",
    }
    assert archive_module.archive_outputs_present(row)
    primary.write_bytes(b"X" * size)
    assert not archive_module.archive_outputs_present(row)


class TestLoadArchivedHashes:
    """Tests for reading the existing archived manifest."""

    def test_missing_file_returns_empty_set(self, tmp_path):
        """A missing manifest is a normal first run."""
        assert load_archived_hashes(tmp_path / "missing_archived.csv") == set()

    def test_empty_file_returns_empty_set(self, tmp_path):
        """A manifest with no header has nothing to lose."""
        path = tmp_path / "catalog_archived.csv"
        path.write_text("", encoding="utf-8")
        assert load_archived_hashes(path) == set()

    def test_reads_hashes(self, tmp_path):
        """Hashes are read, and blank lines and blank Hash cells are ignored."""
        path = tmp_path / "catalog_archived.csv"
        path.write_text("Hash,Original Path\nabc,/a.mp3\n\n,/b.mp3\n", encoding="utf-8")
        assert load_archived_hashes(path) == {"abc"}

    def test_unreadable_file_raises_with_path(self, tmp_path):
        """A manifest that exists but cannot be decoded must not read as empty."""
        path = tmp_path / "catalog_archived.csv"
        path.write_bytes(b"Hash,Original Path\nabc,/\xff.mp3\n")
        with pytest.raises(ValueError, match="catalog_archived.csv"):
            load_archived_hashes(path)

    @pytest.mark.skipif(os.geteuid() == 0, reason="root ignores directory permissions")
    def test_inaccessible_parent_raises(self, tmp_path):
        """A permission error is a clear error with the path, not a traceback or 'missing'."""
        catalog_dir = tmp_path / "catalog"
        catalog_dir.mkdir()
        path = catalog_dir / "catalog_archived.csv"
        path.write_text("Hash\nabc\n", encoding="utf-8")
        catalog_dir.chmod(0)
        try:
            with pytest.raises(ValueError, match="catalog_archived.csv"):
                load_archived_hashes(path)
        finally:
            catalog_dir.chmod(0o700)

    def test_header_without_hash_column_raises(self, tmp_path):
        """A BOM or damaged header hides the Hash column and must not read as empty."""
        path = tmp_path / "catalog_archived.csv"
        path.write_text("\ufeffHash,Original Path\nabc,/a.mp3\n", encoding="utf-8")
        with pytest.raises(ValueError, match="no 'Hash' column"):
            load_archived_hashes(path)


class TestHandleArchiveUnreadableManifest:
    """handle_archive must stop before touching an unreadable manifest."""

    def test_exits_nonzero_and_leaves_manifest_unchanged(self, tmp_path, capsys, monkeypatch):
        monkeypatch.setenv("BESEDY_AUDIO_ARTIFACTS_ROOT", str(tmp_path / "artifacts"))
        source_csv = tmp_path / "audio_catalog_20260101_000000_loudness.csv"
        source_csv.write_text(
            "Hash,Full Path,Duration\nabc,/src/a.mp3,00:01:00\n", encoding="utf-8"
        )
        archived_csv = tmp_path / "audio_catalog_20260101_000000_loudness_archived.csv"
        original = b"Hash,Original Path\nabc,/\xff.mp3\n"
        archived_csv.write_bytes(original)

        result = handle_archive(ArchiveRequest(csv=source_csv, no_symlink=True))

        assert result == 1
        assert archived_csv.read_bytes() == original
        assert str(archived_csv) in capsys.readouterr().err


class TestDataclasses:
    """Tests for dataclass definitions."""

    def test_compressed_entry_immutable(self):
        """CompressedEntry should be immutable (frozen)."""
        entry = CompressedEntry(
            audio_hash="abc",
            source=Path("/a"),
            compressed=Path("/b"),
            format="opus",
            bitrate_kbps=48,
            source_size_bytes=100,
            compressed_size_bytes=50,
            compression_ratio=2.0,
            duration_seconds=60,
        )
        with pytest.raises(AttributeError):
            entry.audio_hash = "xyz"

    def test_skipped_entry_immutable(self):
        """ArchiveSkippedEntry should be immutable (frozen)."""
        entry = ArchiveSkippedEntry(
            audio_hash="abc",
            source=Path("/a"),
            reason="test reason",
        )
        with pytest.raises(AttributeError):
            entry.reason = "new reason"


class TestConstants:
    """Tests for module constants."""

    def test_opus_bitrates_has_all_presets(self):
        """OPUS_BITRATES should have all quality presets."""
        assert set(OPUS_BITRATES.keys()) == {"low", "medium", "high", "max"}

    def test_opus_bitrates_ascending(self):
        """Bitrates should increase with quality."""
        assert OPUS_BITRATES["low"] < OPUS_BITRATES["medium"]
        assert OPUS_BITRATES["medium"] < OPUS_BITRATES["high"]
        assert OPUS_BITRATES["high"] < OPUS_BITRATES["max"]

    def test_m4a_vbr_modes_has_all_presets(self):
        """M4A_VBR_MODES should have all quality presets."""
        assert set(M4A_VBR_MODES.keys()) == {"low", "medium", "high", "max"}

    def test_opus_supported_rates_sorted(self):
        """OPUS_SUPPORTED_RATES should be sorted ascending."""
        assert OPUS_SUPPORTED_RATES == sorted(OPUS_SUPPORTED_RATES)

    def test_opus_supported_rates_values(self):
        """OPUS_SUPPORTED_RATES should be capped at 24kHz for speech archiving."""
        assert OPUS_SUPPORTED_RATES == [8000, 12000, 16000, 24000]


OLD_HEADER = [
    "Hash",
    "Original Path",
    "Compressed Path",
    "Format",
    "Bitrate (kbps)",
    "Original Size (bytes)",
    "Compressed Size (bytes)",
    "Compression Ratio",
    "Duration",
    "added_at",
]


def _write_rows(path: Path, fieldnames: list[str], rows: list[dict[str, str]]) -> None:
    with path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def _read_rows(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    with path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        return list(reader.fieldnames or []), list(reader)


def _entry(audio_hash: str, **aac: object) -> CompressedEntry:
    return CompressedEntry(
        audio_hash=audio_hash,
        source=Path(f"/src/{audio_hash}.mp3"),
        compressed=Path(f"/out/{audio_hash}.webm"),
        format="opus",
        bitrate_kbps=48,
        source_size_bytes=1000,
        compressed_size_bytes=100,
        compression_ratio=10.0,
        duration_seconds=60,
        **aac,  # type: ignore[arg-type]
    )


class TestManifestSchema:
    """Archive operations require the current manifest schema."""

    def test_writes_aac_columns(self, tmp_path):
        path = tmp_path / "archived.csv"
        writer = ArchivedManifestWriter(path)
        writer.write_entry(
            _entry("abc", aac_path=Path("/out/abc.m4a"), aac_size_bytes=120, aac_bitrate_kbps=16)
        )
        writer.write_entry(_entry("def"))
        writer.close()

        _, rows = _read_rows(path)
        assert rows[0]["Compressed AAC Path"] == "/out/abc.m4a"
        assert rows[0]["Compressed AAC Size (bytes)"] == "120"
        assert rows[0]["Compressed AAC Bitrate (kbps)"] == "16"
        assert rows[1]["Compressed AAC Path"] == ""

    def test_append_rejects_old_manifest_without_rewriting(self, tmp_path):
        path = tmp_path / "archived.csv"
        _write_rows(path, OLD_HEADER, [{"Hash": "old", "Compressed Path": "/out/old.webm"}])
        before = path.read_bytes()
        with pytest.raises(ValueError, match="unsupported CSV schema"):
            ArchivedManifestWriter(path, append=True)
        assert path.read_bytes() == before

    def test_append_rejects_unknown_columns(self, tmp_path):
        path = tmp_path / "archived.csv"
        _write_rows(path, ArchivedManifestWriter.FIELDNAMES + ["Note"], [{"Hash": "a"}])
        with pytest.raises(ValueError, match="unexpected.*Note"):
            ArchivedManifestWriter(path, append=True)

    def test_update_rows_sets_columns_by_hash(self, tmp_path):
        path = tmp_path / "archived.csv"
        _write_rows(path, ArchivedManifestWriter.FIELDNAMES, [{"Hash": "a"}, {"Hash": "b", "Format": "opus"}])

        changed = update_manifest_rows(path, {"b": {"Compressed AAC Path": "/out/b.m4a"}})

        header, rows = _read_rows(path)
        assert changed == 1
        assert "Compressed AAC Path" in header
        assert rows[0]["Compressed AAC Path"] == ""
        assert rows[1]["Compressed AAC Path"] == "/out/b.m4a"
        assert rows[1]["Format"] == "opus"
        assert not (tmp_path / ".archived.csv.tmp").exists()


class TestAacQuality:
    """VBR modes for the m4a format."""

    def test_vbr_mode_never_exceeds_the_source(self):
        assert aac_vbr_mode("max", None) == M4A_VBR_MODES["max"]
        assert aac_vbr_mode("max", 40) == 3
        assert aac_vbr_mode("max", 64) == 4
        assert aac_vbr_mode("low", 40) == M4A_VBR_MODES["low"]


def _tone(path: Path, seconds: int = 6) -> Path:
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi",
            "-i", f"sine=frequency=440:duration={seconds}:sample_rate=44100",
            "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", str(path),
        ],
        check=True,
    )
    return path


def _probe(path: Path) -> dict[str, str]:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration,format_name:stream=codec_name",
            "-of", "json", str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    data = json.loads(out)
    return {
        "duration": data["format"]["duration"],
        "format": data["format"]["format_name"],
        "codec": data["streams"][0]["codec_name"],
    }


@pytest.mark.integration
class TestAacCopyEncoding:
    """Real ffmpeg: the copy is AAC in MP4 and lines up with the Opus archive."""

    def _row(self, source: Path) -> CsvAudioRow:
        return CsvAudioRow(audio_hash="c" * 64, full_path=str(source), duration_seconds=6.0)

    def test_writes_opus_and_aac_with_matching_durations(self, tmp_path, require_ffmpeg):
        source = _tone(tmp_path / "talk.mp3")
        output = tmp_path / "out" / "talk_cccccccc.webm"
        aac = output.with_suffix(".m4a")

        result = compress_audio_file(
            self._row(source),
            output,
            format="opus",
            quality="medium",
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
            aac_output_path=aac,
        )

        assert result.skipped is None, result.skipped
        entry = result.compressed
        assert entry is not None
        assert entry.aac_path == aac
        assert entry.aac_size_bytes == aac.stat().st_size
        assert entry.aac_bitrate_kbps and entry.aac_bitrate_kbps > 0
        opus, copy = _probe(output), _probe(aac)
        assert (opus["codec"], copy["codec"]) == ("opus", "aac")
        assert "mp4" in copy["format"]
        # Transcripts and saved positions are shared: the timelines must agree.
        assert abs(float(opus["duration"]) - float(copy["duration"])) < 0.05

    def test_manifest_keeps_catalog_duration_despite_encoder_padding(
        self, tmp_path, require_ffmpeg
    ):
        source = tmp_path / "talk.wav"
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2.495:sample_rate=48000",
                str(source),
            ],
            check=True,
        )
        catalog_duration = round(float(_probe(source)["duration"]))
        row = CsvAudioRow(audio_hash="c" * 64, full_path=str(source), duration_seconds=catalog_duration)
        output = tmp_path / "out" / "talk.webm"
        aac = output.with_suffix(".m4a")

        result = compress_audio_file(
            row,
            output,
            format="opus",
            quality="medium",
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
            aac_output_path=aac,
        )

        assert result.skipped is None, result.skipped
        entry = result.compressed
        assert entry is not None
        assert catalog_duration == 2
        assert round(float(_probe(output)["duration"])) == 3
        manifest = archive_module.manifest_row(entry)
        assert manifest["Duration"] == "00:00:02"
        actual_aac_bitrate = round(aac.stat().st_size * 8 / float(_probe(aac)["duration"]) / 1000)
        assert manifest["Compressed AAC Bitrate (kbps)"] == actual_aac_bitrate
        assert actual_aac_bitrate != round(aac.stat().st_size * 8 / catalog_duration / 1000)

    @pytest.mark.parametrize("quality, bitrate", [("low", None), ("max", 96)])
    def test_copy_uses_the_fixed_vbr_mode_whatever_the_opus_settings(
        self, tmp_path, require_ffmpeg, monkeypatch, quality, bitrate
    ):
        source = _tone(tmp_path / "talk.mp3", seconds=2)
        output = tmp_path / "out" / "talk.webm"
        modes: list[int] = []
        original = archive_module._encode_m4a

        def spy(*args, **kwargs):  # type: ignore[no-untyped-def]
            modes.append(kwargs["vbr_mode"])
            return original(*args, **kwargs)

        monkeypatch.setattr(archive_module, "_encode_m4a", spy)
        result = compress_audio_file(
            self._row(source),
            output,
            format="opus",
            quality=quality,
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
            bitrate_override=bitrate,
            aac_output_path=output.with_suffix(".m4a"),
        )

        assert result.compressed is not None
        assert modes == [archive_module.AAC_COPY_VBR_MODE]

    def test_backfill_uses_the_fixed_vbr_mode(self, tmp_path, require_ffmpeg, monkeypatch):
        source = _tone(tmp_path / "talk.mp3", seconds=2)
        webm = tmp_path / "out" / "talk.webm"
        initial = compress_audio_file(
            self._row(source),
            webm,
            format="opus",
            quality="low",
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
        )
        assert initial.compressed is not None
        modes: list[int] = []
        original = archive_module._encode_m4a

        def spy(*args, **kwargs):  # type: ignore[no-untyped-def]
            modes.append(kwargs["vbr_mode"])
            return original(*args, **kwargs)

        monkeypatch.setattr(archive_module, "_encode_m4a", spy)
        result = archive_module.backfill_aac_copy(
            self._row(source),
            webm,
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
        )

        assert result.values is not None
        assert webm.with_suffix(".m4a").is_file()
        assert modes == [archive_module.AAC_COPY_VBR_MODE]

    def test_a_failed_copy_keeps_the_opus_archive(self, tmp_path, require_ffmpeg, monkeypatch):
        source = _tone(tmp_path / "talk.mp3", seconds=2)
        output = tmp_path / "out" / "talk.webm"
        monkeypatch.setattr(archive_module, "_encode_m4a", lambda *a, **k: (3, "ffmpeg failed: boom"))

        result = compress_audio_file(
            self._row(source),
            output,
            format="opus",
            quality="low",
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
            aac_output_path=output.with_suffix(".m4a"),
        )

        # The recording stays archived and playable; only the copy is missing,
        # and the blank AAC columns let --backfill-aac retry it.
        assert result.skipped is None
        assert result.compressed is not None
        assert result.compressed.aac_path is None
        assert result.warning is not None and result.warning.startswith("aac copy")
        assert output.is_file()


@pytest.mark.integration
class TestArchiveLoudnessContract:
    @pytest.mark.parametrize(
        "contract,measures_again", [(LOUDNESS_CONTRACT, False), (None, True), ("stereo-v0", True)]
    )
    def test_only_current_measurements_are_reused(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, contract, measures_again
    ) -> None:
        source = tmp_path / "talk.mp3"
        source.write_bytes(b"x")
        row = CsvAudioRow(
            "a" * 64,
            str(source),
            duration_seconds=1.0,
            integrated_loudness_lufs="-28",
            true_peak_db="1.8",
            loudness_range_lu="17",
            input_thresh="-40",
            target_offset="2",
            source_true_peak_db="1.9",
            loudness_contract=contract,
        )
        measured = []
        monkeypatch.setattr(archive_module, "probe_input_bitrate", lambda *_: 128)
        monkeypatch.setattr(archive_module, "probe_input_sample_rate", lambda *_: 44100)
        monkeypatch.setattr(
            archive_module,
            "analyze_loudness",
            lambda *_: (measured.append(True) or None, "measured again"),
        )
        monkeypatch.setattr(
            archive_module, "decode_to_temp_wav", lambda *_a, **_kw: (False, "stop here")
        )

        prepared, error = archive_module.prepare_source(
            row, source, ffmpeg_binary="ffmpeg", ffprobe_binary="ffprobe"
        )

        assert prepared is None
        assert bool(measured) == measures_again
        assert error == ("measured again" if measures_again else "decode failed: stop here")


class TestAtomicArchivePublication:
    @pytest.fixture
    def archived_pair(self, tmp_path, require_ffmpeg):
        source = _tone(tmp_path / "talk.mp3", seconds=2)
        row = CsvAudioRow(audio_hash="f" * 64, full_path=str(source), duration_seconds=2.0)
        output = tmp_path / "out" / "talk.webm"
        kwargs = dict(
            format="opus",
            quality="low",
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
            aac_output_path=output.with_suffix(".m4a"),
        )
        result = compress_audio_file(row, output, **kwargs)
        assert result.compressed is not None, result.skipped
        return row, output, kwargs

    def test_preparation_failure_keeps_both_live_files(self, archived_pair, monkeypatch):
        row, output, kwargs = archived_pair
        aac = output.with_suffix(".m4a")
        before = (output.read_bytes(), aac.read_bytes())
        monkeypatch.setattr(
            archive_module, "prepare_source", lambda *_a, **_kw: (None, "decode failed")
        )

        result = compress_audio_file(row, output, force=True, **kwargs)

        assert result.skipped is not None
        assert (output.read_bytes(), aac.read_bytes()) == before
        assert not list(output.parent.glob(".besedy-tmp-*"))

    @pytest.mark.parametrize("failure", ["encode", "empty", "invalid", "codec", "duration"])
    def test_bad_candidate_keeps_both_live_files(self, archived_pair, monkeypatch, failure):
        row, output, kwargs = archived_pair
        aac = output.with_suffix(".m4a")
        before = (output.read_bytes(), aac.read_bytes())
        original = archive_module._run_ffmpeg

        def fail(cmd, candidate):
            assert candidate.parent == output.parent and candidate != output
            if failure == "duration":
                return original([*cmd[:-1], "-t", "0.2", cmd[-1]], candidate)
            if failure == "codec":
                shutil.copyfile(Path(cmd[cmd.index("-i") + 1]), candidate)
            else:
                candidate.write_bytes(b"" if failure == "empty" else b"partial output")
            return "encoder failed" if failure == "encode" else None

        monkeypatch.setattr(archive_module, "_run_ffmpeg", fail)
        result = compress_audio_file(row, output, force=True, **kwargs)

        assert result.compressed is None and result.skipped is not None
        assert (output.read_bytes(), aac.read_bytes()) == before
        assert not list(output.parent.glob(".besedy-tmp-*"))

    @pytest.mark.parametrize("phase", ["primary", "aac"])
    def test_interrupt_during_encoding_keeps_both_files(self, archived_pair, monkeypatch, phase):
        row, output, kwargs = archived_pair
        aac = output.with_suffix(".m4a")
        before = (output.read_bytes(), aac.read_bytes())
        original = archive_module._run_ffmpeg

        def interrupt(cmd, candidate):
            if candidate.suffix == (".webm" if phase == "primary" else ".m4a"):
                candidate.write_bytes(b"interrupted output")
                raise KeyboardInterrupt
            return original(cmd, candidate)

        monkeypatch.setattr(archive_module, "_run_ffmpeg", interrupt)
        with pytest.raises(KeyboardInterrupt):
            compress_audio_file(row, output, force=True, **kwargs)

        assert (output.read_bytes(), aac.read_bytes()) == before
        assert not list(output.parent.glob(".besedy-tmp-*"))

    @pytest.mark.parametrize("valid_old_aac", [True, False])
    def test_optional_aac_failure_only_advertises_a_valid_retained_copy(
        self, archived_pair, monkeypatch, valid_old_aac
    ):
        row, output, kwargs = archived_pair
        aac = output.with_suffix(".m4a")
        if not valid_old_aac:
            aac.write_bytes(b"old invalid AAC")
        old_aac = aac.read_bytes()
        old_inode = output.stat().st_ino

        def fail(_prepared, candidate, **_kwargs):
            candidate.write_bytes(b"partial AAC")
            return "encoder failed"

        monkeypatch.setattr(archive_module, "_encode_m4a", fail)
        result = compress_audio_file(row, output, force=True, **kwargs)

        assert result.skipped is None and result.compressed is not None
        assert result.warning is not None
        assert output.stat().st_ino != old_inode
        assert _probe(output)["codec"] == "opus"
        assert aac.read_bytes() == old_aac
        entry = result.compressed
        if valid_old_aac:
            assert entry.aac_path == aac and entry.aac_size_bytes == aac.stat().st_size
            assert entry.aac_bitrate_kbps == round(
                aac.stat().st_size * 8 / float(_probe(aac)["duration"]) / 1000
            )
        else:
            assert entry.aac_path is None
            assert entry.aac_size_bytes is None and entry.aac_bitrate_kbps is None
        assert not list(output.parent.glob(".besedy-tmp-*"))

    def test_success_replaces_symlink_entries_without_changing_their_targets(self, archived_pair):
        row, output, kwargs = archived_pair
        aac = output.with_suffix(".m4a")
        preserved = []
        for path in (output, aac):
            target = path.with_name(f"old-{path.name}")
            path.rename(target)
            path.symlink_to(target)
            preserved.append((target, target.read_bytes()))

        result = compress_audio_file(row, output, force=True, **kwargs)

        assert result.compressed is not None
        assert not output.is_symlink() and not aac.is_symlink()
        assert all(target.read_bytes() == content for target, content in preserved)
        assert not list(output.parent.glob(".besedy-tmp-*"))

    def test_m4a_overwrite_failure_keeps_the_old_archive(self, archived_pair, monkeypatch):
        row, output, kwargs = archived_pair
        aac = output.with_suffix(".m4a")
        before = aac.read_bytes()

        def fail(_cmd, candidate):
            candidate.write_bytes(b"partial M4A")
            return "encoder failed"

        monkeypatch.setattr(archive_module, "_run_ffmpeg", fail)
        result = compress_audio_file(
            row, aac, force=True, **{**kwargs, "format": "m4a", "aac_output_path": None}
        )

        assert result.skipped is not None and aac.read_bytes() == before
        assert not list(aac.parent.glob(".besedy-tmp-*"))

    def test_backfill_rejects_a_timeline_that_no_longer_matches_the_opus_archive(
        self, archived_pair, tmp_path
    ):
        _, output, _ = archived_pair
        aac = output.with_suffix(".m4a")
        before = (output.read_bytes(), aac.read_bytes())
        source = _tone(tmp_path / "changed.mp3", seconds=1)
        row = CsvAudioRow(audio_hash="f" * 64, full_path=str(source), duration_seconds=1.0)

        result = archive_module.backfill_aac_copy(
            row,
            output,
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
        )

        assert result.values is None and result.skipped is not None
        assert "duration" in result.skipped.reason
        assert (output.read_bytes(), aac.read_bytes()) == before
        assert not list(aac.parent.glob(".besedy-tmp-*"))

    @pytest.mark.parametrize("format", ["opus", "m4a"])
    def test_initial_encode_failure_leaves_no_final_or_partial_output(
        self, tmp_path, require_ffmpeg, monkeypatch, format
    ):
        source = _tone(tmp_path / "talk.mp3", seconds=1)
        row = CsvAudioRow(audio_hash="f" * 64, full_path=str(source), duration_seconds=1.0)
        output = tmp_path / "out" / ("talk.webm" if format == "opus" else "talk.m4a")

        def fail(_cmd, candidate):
            candidate.write_bytes(b"partial output")
            return "encoder failed"

        monkeypatch.setattr(archive_module, "_run_ffmpeg", fail)
        result = compress_audio_file(
            row,
            output,
            format=format,
            quality="low",
            ffmpeg_binary="ffmpeg",
            ffprobe_binary="ffprobe",
            use_fdk=False,
        )

        assert result.skipped is not None
        assert not output.exists()
        assert not list(output.parent.glob(".besedy-tmp-*"))


@pytest.mark.integration
class TestArchiveAndBackfill:
    """handle_archive writes the copy, and --backfill-aac adds it later."""

    def _catalog(self, tmp_path: Path, monkeypatch) -> tuple[Path, Path]:  # type: ignore[no-untyped-def]
        monkeypatch.setenv("BESEDY_AUDIO_ARTIFACTS_ROOT", str(tmp_path / "artifacts"))
        (tmp_path / "media").mkdir()
        source = _tone(tmp_path / "media" / "talk.mp3", seconds=3)
        loudness = tmp_path / "audio_catalog_20260101_000000_loudness.csv"
        loudness.write_text(
            f"Hash,Full Path,Duration\n{'d' * 64},{source},00:00:03\n", encoding="utf-8"
        )
        return loudness, loudness.with_name(f"{loudness.stem}_archived.csv")

    def test_archive_writes_both_files(self, tmp_path, require_ffmpeg, monkeypatch):
        loudness, archived = self._catalog(tmp_path, monkeypatch)

        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True)) == 0

        _, rows = _read_rows(archived)
        webm, m4a = Path(rows[0]["Compressed Path"]), Path(rows[0]["Compressed AAC Path"])
        assert webm.suffix == ".webm" and webm.is_file()
        assert m4a == webm.with_suffix(".m4a") and m4a.is_file()
        assert rows[0]["Compressed AAC Size (bytes)"] == str(m4a.stat().st_size)

    @pytest.mark.parametrize("damage", ["missing", "truncated", "row cut off"])
    def test_resume_repairs_incomplete_archive_once(
        self, tmp_path, require_ffmpeg, monkeypatch, damage
    ):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        request = ArchiveRequest(csv=loudness, no_symlink=True)
        assert handle_archive(request) == 0
        (entry,) = _read_rows(archived)[1]
        path = Path(entry["Compressed Path"])
        if damage == "missing":
            path.unlink()
        elif damage == "truncated":
            path.write_bytes(path.read_bytes()[:32])
        else:
            header = archived.read_text(encoding="utf-8").splitlines()[0]
            archived.write_text(f"{header}\n{entry['Hash']},/cut", encoding="utf-8")
        assert handle_archive(request) == 0
        (updated,) = _read_rows(archived)[1]
        assert updated["Hash"] == entry["Hash"]
        assert _probe(Path(updated["Compressed Path"]))["codec"] == "opus"
        stamp = archived.stat().st_mtime_ns
        assert handle_archive(request) == 0
        assert archived.stat().st_mtime_ns == stamp

    def test_resume_recreates_missing_archive_root_without_repeating_subdirectory(
        self, tmp_path, require_ffmpeg, monkeypatch
    ):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        columns, rows = _read_rows(loudness)
        rows[0]["Scan Root"] = str(tmp_path)
        _write_rows(loudness, [*columns, "Scan Root"], rows)
        request = ArchiveRequest(csv=loudness, no_symlink=True)
        assert handle_archive(request) == 0
        (entry,) = _read_rows(archived)[1]
        primary = Path(entry["Compressed Path"])
        assert primary.parent.name == "media"
        root = tmp_path / "artifacts" / "audio_archived_20260101_000000"
        shutil.rmtree(root)

        assert handle_archive(request) == 0

        (repaired,) = _read_rows(archived)[1]
        assert repaired["Compressed Path"] == str(primary)
        assert primary.is_file()

    @pytest.mark.parametrize("damage", ["missing", "truncated"])
    def test_only_backfill_repairs_optional_copy_without_replacing_primary(
        self, tmp_path, require_ffmpeg, monkeypatch, damage
    ):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True)) == 0
        (entry,) = _read_rows(archived)[1]
        primary = Path(entry["Compressed Path"])
        stamp = primary.stat().st_mtime_ns
        copy = Path(entry["Compressed AAC Path"])
        if damage == "missing":
            copy.unlink()
        else:
            copy.write_bytes(copy.read_bytes()[:32])

        manifest_stamp = archived.stat().st_mtime_ns
        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True)) == 0
        assert archived.stat().st_mtime_ns == manifest_stamp
        assert primary.stat().st_mtime_ns == stamp

        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True, backfill_aac=True)) == 0

        (updated,) = _read_rows(archived)[1]
        assert copy.stat().st_size == int(updated["Compressed AAC Size (bytes)"]) > 32
        assert _probe(copy)["codec"] == "aac"
        assert primary.stat().st_mtime_ns == stamp

    def test_no_aac_then_backfill(self, tmp_path, require_ffmpeg, monkeypatch):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True, aac_copy=False)) == 0
        _, rows = _read_rows(archived)
        webm = Path(rows[0]["Compressed Path"])
        assert rows[0]["Compressed AAC Path"] == ""
        stamp = webm.stat().st_mtime_ns
        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True)) == 0
        assert webm.stat().st_mtime_ns == stamp
        assert not webm.with_suffix(".m4a").exists()

        request = ArchiveRequest(csv=loudness, no_symlink=True, backfill_aac=True)
        assert handle_archive(request) == 0

        _, rows = _read_rows(archived)
        assert rows[0]["Compressed AAC Path"] == str(webm.with_suffix(".m4a"))
        assert webm.with_suffix(".m4a").is_file()
        assert rows[0]["Compressed Path"] == str(webm)  # the Opus row is otherwise unchanged

        # Nothing left to do on a second run.
        stamp = archived.stat().st_mtime_ns
        assert handle_archive(request) == 0
        assert archived.stat().st_mtime_ns == stamp

    @pytest.mark.parametrize("backfill", [False, True])
    def test_failed_overwrite_keeps_artifacts_and_manifest(
        self, tmp_path, require_ffmpeg, monkeypatch, backfill
    ):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True)) == 0
        _, rows = _read_rows(archived)
        paths = [Path(rows[0][column]) for column in ("Compressed Path", "Compressed AAC Path")]
        before = [path.read_bytes() for path in paths]
        manifest_before = archived.read_bytes()

        def fail(_cmd, candidate):
            candidate.write_bytes(b"partial output")
            return "encoder failed"

        monkeypatch.setattr(archive_module, "_run_ffmpeg", fail)
        assert (
            handle_archive(
                ArchiveRequest(
                    csv=loudness,
                    no_symlink=True,
                    overwrite=True,
                    backfill_aac=backfill,
                    continue_on_error=True,
                )
            )
            == EXIT_ROWS_SKIPPED
        )

        assert [path.read_bytes() for path in paths] == before
        assert archived.read_bytes() == manifest_before
        assert not list(paths[0].parent.glob(".besedy-tmp-*"))

    def test_success_records_only_published_artifacts(self, tmp_path, require_ffmpeg, monkeypatch):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        original = ArchivedManifestWriter.write_entry
        written = []

        def record(writer, entry):
            assert _probe(entry.compressed)["codec"] == "opus"
            assert entry.compressed_size_bytes == entry.compressed.stat().st_size
            assert entry.aac_path is not None and _probe(entry.aac_path)["codec"] == "aac"
            assert entry.aac_size_bytes == entry.aac_path.stat().st_size
            assert ".besedy-tmp-" not in str(entry.compressed)
            written.append(entry)
            return original(writer, entry)

        monkeypatch.setattr(ArchivedManifestWriter, "write_entry", record)
        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True)) == 0
        assert len(written) == 1
        _, rows = _read_rows(archived)
        assert rows[0]["Compressed Path"] == str(written[0].compressed)
        assert rows[0]["Compressed AAC Path"] == str(written[0].aac_path)

    def test_interrupted_backfill_keeps_old_copy_and_manifest(
        self, tmp_path, require_ffmpeg, monkeypatch
    ):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        assert handle_archive(ArchiveRequest(csv=loudness, no_symlink=True)) == 0
        _, rows = _read_rows(archived)
        aac = Path(rows[0]["Compressed AAC Path"])
        before = aac.read_bytes(), archived.read_bytes()

        def interrupt(_cmd, candidate):
            candidate.write_bytes(b"interrupted AAC")
            raise KeyboardInterrupt

        monkeypatch.setattr(archive_module, "_run_ffmpeg", interrupt)
        with pytest.raises(KeyboardInterrupt):
            handle_archive(
                ArchiveRequest(csv=loudness, no_symlink=True, overwrite=True, backfill_aac=True)
            )

        assert (aac.read_bytes(), archived.read_bytes()) == before
        assert not list(aac.parent.glob(".besedy-tmp-*"))

    def test_row_that_fails_to_encode_is_skipped_with_exit_2(
        self, tmp_path, require_ffmpeg, monkeypatch
    ):
        monkeypatch.setenv("BESEDY_AUDIO_ARTIFACTS_ROOT", str(tmp_path / "artifacts"))
        (tmp_path / "media").mkdir()
        good = _tone(tmp_path / "media" / "talk.mp3", seconds=3)
        broken = tmp_path / "media" / "broken.mp3"
        broken.write_bytes(b"not audio at all")
        loudness = tmp_path / "audio_catalog_20260101_000000_loudness.csv"
        loudness.write_text(
            f"Hash,Full Path,Duration\n{'d' * 64},{good},00:00:03\n{'e' * 64},{broken},00:00:03\n",
            encoding="utf-8",
        )

        request = ArchiveRequest(
            csv=loudness, no_symlink=True, aac_copy=False, continue_on_error=True
        )
        assert handle_archive(request) == EXIT_ROWS_SKIPPED
        _, rows = _read_rows(loudness.with_name(f"{loudness.stem}_archived.csv"))
        assert [row["Hash"] for row in rows] == ["d" * 64]

    def test_archives_past_a_row_without_a_duration_and_reports_it(
        self, tmp_path, require_ffmpeg, monkeypatch, capsys
    ):
        loudness, archived = self._catalog(tmp_path, monkeypatch)
        with loudness.open("a", encoding="utf-8") as handle:
            handle.write(f"{'e' * 64},{tmp_path / 'media' / 'no-duration.mp3'},\n")

        request = ArchiveRequest(csv=loudness, no_symlink=True, aac_copy=False)
        assert handle_archive(request) == EXIT_ROWS_SKIPPED
        assert "no-duration.mp3" in capsys.readouterr().err
        _, rows = _read_rows(archived)
        assert [row["Hash"] for row in rows] == ["d" * 64]


class TestBackfillSafety:
    """Backfill selection, locking and manifest writes."""

    @pytest.fixture
    def backfill_tools(self, monkeypatch):
        monkeypatch.setattr(archive_module, "resolve_audio_executable", lambda binary: str(binary))
        monkeypatch.setattr(archive_module, "select_aac_encoder", lambda *_: False)

    def _manifest(self, tmp_path: Path, rows: list[dict[str, str]]) -> Path:
        path = tmp_path / "audio_catalog_20260101_000000_loudness_archived.csv"
        _write_rows(path, ArchivedManifestWriter.FIELDNAMES, rows)
        return path

    def _source_catalog(self, manifest: Path, rows: list[CsvAudioRow]) -> Path:
        path = manifest.with_name(f"{manifest.stem.removesuffix('_archived')}.csv")
        _write_rows(
            path,
            ["Hash", "Full Path", "Duration"],
            [
                {"Hash": row.audio_hash, "Full Path": row.full_path, "Duration": "00:00:01"}
                for row in rows
            ],
        )
        return path

    def test_selects_each_hash_once_and_only_webm_archives(self, tmp_path):
        webm = tmp_path / "a.webm"
        webm.write_bytes(b"x")
        m4a_archive = tmp_path / "b.m4a"
        m4a_archive.write_bytes(b"x")
        rows = [
            CsvAudioRow(audio_hash="a" * 64, full_path=str(tmp_path / "a.mp3")),
            CsvAudioRow(audio_hash="b" * 64, full_path=str(tmp_path / "b.mp3")),
        ]
        manifest_rows = [
            # A resumed --overwrite run can list a hash twice.
            {"Hash": "a" * 64, "Compressed Path": str(webm), "Format": "opus", "Bitrate (kbps)": "40"},
            {"Hash": "a" * 64, "Compressed Path": str(webm), "Format": "opus", "Bitrate (kbps)": "40"},
            # Blank Format but an .m4a archive: never replaced by a copy.
            {"Hash": "b" * 64, "Compressed Path": str(m4a_archive), "Format": ""},
        ]

        jobs, skipped = archive_module._select_backfill_jobs(ArchiveRequest(), rows, manifest_rows)

        assert [(row.audio_hash, path) for row, path in jobs] == [("a" * 64, webm)]
        assert skipped == []

    @pytest.mark.parametrize(
        ("missing", "reason"),
        [
            ("source", "source file not found"),
            ("archive", "archive file not found"),
            ("catalog row", "not in source catalog"),
            ("empty catalog", "not in source catalog"),
        ],
    )
    @pytest.mark.parametrize("limit", [None, 1])
    def test_missing_backfill_inputs_report_incomplete_work(
        self, tmp_path, backfill_tools, capsys, missing, reason, limit
    ):
        manifest, rows = self._jobs(tmp_path, ["a" * 64])
        if missing != "source":
            Path(rows[0].full_path).write_bytes(b"source")
        if missing == "archive":
            (tmp_path / "a.webm").unlink()
        elif missing == "catalog row":
            rows = [CsvAudioRow(audio_hash="b" * 64, full_path=str(tmp_path / "b.mp3"))]
        elif missing == "empty catalog":
            rows = []
        catalog = self._source_catalog(manifest, rows)
        original_manifest = manifest.read_bytes()

        result = handle_archive(
            ArchiveRequest(csv=catalog, backfill_aac=True, no_symlink=True, limit=limit)
        )

        assert result == EXIT_ROWS_SKIPPED
        assert reason in capsys.readouterr().out
        assert manifest.read_bytes() == original_manifest
        assert not (tmp_path / "a.m4a").exists()

    def test_existing_aac_backfill_is_a_successful_noop(
        self, tmp_path, backfill_tools, monkeypatch
    ):
        manifest, rows = self._jobs(tmp_path, ["a" * 64])
        copy = tmp_path / "a.m4a"
        contents = b"0000ftypexisting AAC"
        copy.write_bytes(contents)
        update_manifest_rows(
            manifest, {"a" * 64: archive_module.aac_manifest_values(copy, len(contents), 40)}
        )
        catalog = self._source_catalog(manifest, rows)
        original_manifest = manifest.read_bytes()
        monkeypatch.setattr(
            archive_module, "backfill_aac_copy", lambda *_a, **_kw: pytest.fail("copy exists")
        )

        assert handle_archive(ArchiveRequest(csv=catalog, backfill_aac=True, no_symlink=True)) == 0
        assert manifest.read_bytes() == original_manifest
        assert copy.read_bytes() == contents

    @pytest.mark.parametrize("limit", [0, 1])
    def test_backfill_limit_excludes_known_rows_without_reporting_missing_work(
        self, tmp_path, backfill_tools, monkeypatch, capsys, limit
    ):
        manifest, rows = self._jobs(tmp_path, ["a" * 64, "b" * 64])
        # Manifest order does not choose the first N source rows. The excluded
        # row also has a missing archive, which must not turn this into exit 2.
        header, manifest_rows = _read_rows(manifest)
        _write_rows(manifest, header, list(reversed(manifest_rows)))
        (tmp_path / "b.webm").unlink()
        catalog = self._source_catalog(manifest, rows)
        calls: list[str] = []
        monkeypatch.setattr(archive_module, "backfill_aac_copy", self._fake_copy(calls))

        result = handle_archive(
            ArchiveRequest(csv=catalog, backfill_aac=True, no_symlink=True, limit=limit)
        )

        assert result == 0
        assert calls == (["a" * 64] if limit else [])
        by_hash = {row["Hash"]: row for row in _read_rows(manifest)[1]}
        assert by_hash["a" * 64].get("Compressed AAC Path", "") == (
            str(tmp_path / "a.m4a") if limit else ""
        )
        assert by_hash["b" * 64].get("Compressed AAC Path", "") == ""
        assert "not in source catalog" not in capsys.readouterr().out

    def test_missing_backfill_archive_keeps_successful_manifest_updates(
        self, tmp_path, backfill_tools, monkeypatch
    ):
        manifest, rows = self._jobs(tmp_path, ["a" * 64, "b" * 64])
        (tmp_path / "a.webm").unlink()
        catalog = self._source_catalog(manifest, rows)

        def successful_copy(row, path, **kwargs):
            copy = path.with_suffix(".m4a")
            copy.write_bytes(b"AAC copy")
            return archive_module.AacBackfillResult(
                row.audio_hash, {"Compressed AAC Path": str(copy)}, None
            )

        monkeypatch.setattr(archive_module, "backfill_aac_copy", successful_copy)

        result = handle_archive(ArchiveRequest(csv=catalog, backfill_aac=True, no_symlink=True))

        assert result == EXIT_ROWS_SKIPPED
        by_hash = {row["Hash"]: row for row in _read_rows(manifest)[1]}
        assert set(by_hash) == {"a" * 64, "b" * 64}
        assert by_hash["a" * 64].get("Compressed AAC Path", "") == ""
        assert by_hash["b" * 64]["Compressed AAC Path"] == str(tmp_path / "b.m4a")
        assert by_hash["b" * 64]["Compressed Path"] == str(tmp_path / "b.webm")
        assert (tmp_path / "b.m4a").read_bytes() == b"AAC copy"

    def test_manifest_writes_keep_symlinks_and_permissions(self, tmp_path):
        target = tmp_path / "real_archived.csv"
        _write_rows(target, ArchivedManifestWriter.FIELDNAMES, [{"Hash": "a"}])
        target.chmod(0o664)
        link = tmp_path / "archived.csv"
        link.symlink_to(target)

        update_manifest_rows(link, {"a": {"Compressed AAC Path": "/out/a.m4a"}})

        assert link.is_symlink()
        assert _read_rows(target)[1][0]["Compressed AAC Path"] == "/out/a.m4a"
        assert oct(target.stat().st_mode & 0o777) == oct(0o664)

    @pytest.mark.integration
    def test_records_each_copy_as_it_finishes(self, tmp_path, require_ffmpeg, monkeypatch):
        """An interrupted run must keep the copies it already made."""
        webms = []
        for name in ("a", "b"):
            webm = tmp_path / f"{name}.webm"
            webm.write_bytes(b"x")
            webms.append(webm)
        rows = [CsvAudioRow(audio_hash=n * 64, full_path=str(tmp_path / f"{n}.mp3")) for n in "ab"]
        manifest = self._manifest(
            tmp_path,
            [{"Hash": n * 64, "Compressed Path": str(w), "Format": "opus"} for n, w in zip("ab", webms)],
        )
        monkeypatch.setattr(
            archive_module,
            "backfill_aac_copy",
            lambda row, path, **kwargs: archive_module.AacBackfillResult(
                row.audio_hash, {"Compressed AAC Path": str(path.with_suffix(".m4a"))}, None
            ),
        )
        writes: list[set[str]] = []
        original = archive_module.update_manifest_rows

        def recording(path, updates):  # type: ignore[no-untyped-def]
            writes.append(set(updates))
            return original(path, updates)

        monkeypatch.setattr(archive_module, "update_manifest_rows", recording)

        assert archive_module.run_aac_backfill(ArchiveRequest(parallel=1), rows, manifest) == 0
        assert writes == [{"a" * 64}, {"b" * 64}] or writes == [{"b" * 64}, {"a" * 64}]
        assert {r["Compressed AAC Path"] for r in _read_rows(manifest)[1]} == {
            str(w.with_suffix(".m4a")) for w in webms
        }

    def _fake_copy(self, calls=None, delay=0.0, fail=()):
        import time

        def fake(row, path, **kwargs):
            if calls is not None:
                calls.append(row.audio_hash)
            time.sleep(delay)
            if row.audio_hash in fail:
                raise RuntimeError("encoder vanished")
            return archive_module.AacBackfillResult(
                row.audio_hash, {"Compressed AAC Path": str(path.with_suffix(".m4a"))}, None
            )

        return fake

    def _jobs(self, tmp_path: Path, hashes: list[str]) -> tuple[Path, list[CsvAudioRow]]:
        manifest_rows = []
        for h in hashes:
            webm = tmp_path / f"{h[0]}.webm"
            webm.write_bytes(b"x")
            manifest_rows.append({"Hash": h, "Compressed Path": str(webm), "Format": "opus"})
        rows = [CsvAudioRow(audio_hash=h, full_path=str(tmp_path / f"{h[0]}.mp3")) for h in hashes]
        return self._manifest(tmp_path, manifest_rows), rows

    @pytest.mark.integration
    def test_waits_for_the_manifest_lock(self, tmp_path, require_ffmpeg, monkeypatch):
        """The archive writer holds this lock while it appends a row."""
        import fcntl
        import threading
        import time

        manifest, rows = self._jobs(tmp_path, ["a" * 64])
        monkeypatch.setattr(archive_module, "backfill_aac_copy", self._fake_copy())
        lock_path = tmp_path / f".{manifest.name}.lock"

        with lock_path.open("a+") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            worker = threading.Thread(
                target=archive_module.run_aac_backfill, args=(ArchiveRequest(), rows, manifest)
            )
            worker.start()
            time.sleep(0.5)
            assert worker.is_alive()
            assert _read_rows(manifest)[1][0].get("Compressed AAC Path", "") == ""
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        worker.join(timeout=10)

        assert not worker.is_alive()
        assert _read_rows(manifest)[1][0]["Compressed AAC Path"] == str(tmp_path / "a.m4a")

    def test_an_open_writer_appends_to_the_rewritten_manifest(self, tmp_path):
        """A running archive keeps its rows when a backfill replaces the file."""
        manifest = self._manifest(tmp_path, [{"Hash": "a" * 64, "Format": "opus"}])
        writer = ArchivedManifestWriter(manifest, append=True)

        update_manifest_rows(manifest, {"a" * 64: {"Compressed AAC Path": "/out/a.m4a"}})
        writer.write_entry(
            CompressedEntry(
                audio_hash="b" * 64,
                source=Path("/src/b.mp3"),
                compressed=Path("/out/b.webm"),
                format="opus",
                bitrate_kbps=32,
                source_size_bytes=10,
                compressed_size_bytes=5,
                compression_ratio=2.0,
                duration_seconds=1,
            )
        )
        writer.close()

        written = _read_rows(manifest)[1]
        assert [row["Hash"] for row in written] == ["a" * 64, "b" * 64]
        assert written[0]["Compressed AAC Path"] == "/out/a.m4a"

    @pytest.mark.integration
    def test_a_failing_copy_is_skipped_and_the_rest_continue(
        self, tmp_path, require_ffmpeg, monkeypatch, capsys
    ):
        manifest, rows = self._jobs(tmp_path, ["a" * 64, "b" * 64])
        monkeypatch.setattr(
            archive_module, "backfill_aac_copy", self._fake_copy(fail={"a" * 64})
        )

        archive_module.run_aac_backfill(ArchiveRequest(), rows, manifest)

        by_hash = {row["Hash"]: row for row in _read_rows(manifest)[1]}
        assert by_hash["a" * 64].get("Compressed AAC Path", "") == ""
        assert by_hash["b" * 64]["Compressed AAC Path"] == str(tmp_path / "b.m4a")
        assert "exception: encoder vanished" in capsys.readouterr().out

    @pytest.mark.integration
    def test_interrupt_keeps_recorded_copies_and_starts_no_queued_ones(
        self, tmp_path, require_ffmpeg, monkeypatch, capsys
    ):
        manifest, rows = self._jobs(tmp_path, ["a" * 64, "b" * 64, "c" * 64])
        calls: list[str] = []
        monkeypatch.setattr(
            archive_module, "backfill_aac_copy", self._fake_copy(calls, delay=0.3)
        )
        real_update = archive_module.update_manifest_rows
        interrupted = []

        def update_then_interrupt(path, updates):
            changed = real_update(path, updates)
            if not interrupted:
                interrupted.append(True)
                raise KeyboardInterrupt
            return changed

        monkeypatch.setattr(archive_module, "update_manifest_rows", update_then_interrupt)

        with pytest.raises(KeyboardInterrupt):
            archive_module.run_aac_backfill(ArchiveRequest(parallel=1), rows, manifest)

        # The first copy was recorded; the one being encoded (whose ffmpeg a
        # real Ctrl-C stops too) is not waited for; the third never started.
        assert calls[0] == "a" * 64
        assert "c" * 64 not in calls
        by_hash = {row["Hash"]: row for row in _read_rows(manifest)[1]}
        assert by_hash["a" * 64]["Compressed AAC Path"] == str(tmp_path / "a.m4a")
        assert by_hash["b" * 64].get("Compressed AAC Path", "") == ""
        assert by_hash["c" * 64].get("Compressed AAC Path", "") == ""
        assert "Run --backfill-aac again" in capsys.readouterr().out

    @pytest.mark.integration
    def test_waits_for_the_catalog_ingest_lock(self, tmp_path, require_ffmpeg, monkeypatch):
        """An ingest worker on an older release appends under this lock only."""
        import fcntl
        import threading
        import time

        manifest, rows = self._jobs(tmp_path, ["a" * 64])
        monkeypatch.setattr(archive_module, "backfill_aac_copy", self._fake_copy())

        with (tmp_path / ".ingest-20260101_000000.lock").open("a+") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            worker = threading.Thread(
                target=archive_module.run_aac_backfill, args=(ArchiveRequest(), rows, manifest)
            )
            worker.start()
            time.sleep(0.5)
            assert worker.is_alive()
            assert _read_rows(manifest)[1][0].get("Compressed AAC Path", "") == ""
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        worker.join(timeout=10)

        assert not worker.is_alive()
        assert _read_rows(manifest)[1][0]["Compressed AAC Path"] == str(tmp_path / "a.m4a")

    @pytest.mark.integration
    def test_a_copy_whose_row_was_removed_is_deleted(
        self, tmp_path, require_ffmpeg, monkeypatch, capsys
    ):
        manifest, rows = self._jobs(tmp_path, ["a" * 64])

        def copy_while_removed(row, path, **kwargs):
            copy = path.with_suffix(".m4a")
            copy.write_bytes(b"aac")
            # `catalog remove` drops the row while the copy is encoding.
            _write_rows(manifest, ArchivedManifestWriter.FIELDNAMES, [])
            return archive_module.AacBackfillResult(
                row.audio_hash, {"Compressed AAC Path": str(copy)}, None
            )

        monkeypatch.setattr(archive_module, "backfill_aac_copy", copy_while_removed)

        archive_module.run_aac_backfill(ArchiveRequest(), rows, manifest)

        assert not (tmp_path / "a.m4a").exists()
        out = capsys.readouterr().out
        assert "no longer in the manifest" in out
        assert "AAC copies added: 0" in out
