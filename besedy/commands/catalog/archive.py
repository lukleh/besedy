"""Audio archive command - compress audio to Opus/WebM or M4A with EBU R128 normalization.

Opus archives also get an AAC-in-MP4 copy by default, encoded from the same
decoded source with the same loudness measurement. iOS Safari loads a WebM
file whole into its GPU process instead of streaming it, which fails for
multi-hour recordings; the MP4 copy streams with range requests.

Ownership note:
- keep catalog-manifest coordination, output layout, and CLI-facing reporting here
- keep reusable audio-analysis and codec primitives in `besedy.lib.audio.*`
"""

from __future__ import annotations

import argparse
import csv
import fcntl
import os
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Iterator

from rich.console import Console
from rich.markup import escape as rich_escape
from rich.progress import (
    BarColumn,
    Progress,
    SpinnerColumn,
    TaskProgressColumn,
    TextColumn,
    TimeElapsedColumn,
)

from besedy.commands.catalog.archive_ffmpeg import (
    analyze_loudness,
    build_m4a_command,
    build_opus_command,
    check_encoder_available,
    nearest_opus_sample_rate,
    probe_input_bitrate,
    probe_input_sample_rate,
)
from besedy.commands.catalog.csv_utils import load_audio_rows, resolve_catalog_csv
from besedy.commands.catalog.default_paths import (
    get_default_archived_symlink,
    get_default_loudness_symlink,
)
from besedy.commands.catalog.metadata import format_duration
from besedy.core.paths import (
    extract_timestamp_from_archived_catalog,
    extract_timestamp_from_loudness_catalog,
    resolve_audio_artifacts_root,
)
from besedy.core.symlinks import (
    create_or_update_symlink,
    validate_symlink_can_be_created,
)
from besedy.core.system import detect_logical_cpus
from besedy.lib.audio.archive_outputs import aac_copy_present, archive_outputs_present
from besedy.lib.audio.decode import decode_to_temp_wav
from besedy.lib.audio.join import probe_audio_file
from besedy.lib.audio.probe import measure_audio_duration_seconds
from besedy.lib.audio.processing import (
    DECLIP_THRESHOLD_DBTP,
    resolve_audio_executable,
    validate_audio_duration,
)
from besedy.lib.audio.quality import needs_declipping
from besedy.lib.audio.types import format_size
from besedy.lib.catalog.hash_decoder_check import HashDecoderMismatchError
from besedy.lib.catalog.manager import require_csv_columns
from besedy.lib.catalog.verified_source import verified_source
from besedy.lib.data.atomic_io import atomic_path, rewrite_lock
from besedy.lib.workflow.common import EXIT_ROWS_SKIPPED, CsvAudioRow

# =============================================================================
# Constants
# =============================================================================

# Compression presets optimized for speech (tested on 7-hour recordings)
# At 32kbps Opus with voip mode, speech remains intelligible with 50% size reduction
OPUS_BITRATES: dict[str, int] = {"low": 32, "medium": 48, "high": 64, "max": 96}
M4A_VBR_MODES: dict[str, int] = {"low": 2, "medium": 3, "high": 4, "max": 5}

# FDK VBR mode of the AAC-in-MP4 copy, the same for every recording (#291).
# On 10-minute excerpts of 20 archive recordings (24 kHz mono), mode 3
# averaged about 59 kbps and mode 4 about 73; ViSQOL (audio mode) scored them
# 4.69 and 4.71 of about 4.75, never more than 0.07 apart, and NISQA found no
# difference, so the larger mode buys nothing audible. On one of those
# excerpts, modes 1 and 2 were no smaller than mode 3.
AAC_COPY_VBR_MODE = 3

# Super-wideband sample rate - optimal for speech (captures 0-12 kHz)
# 24 kHz is sufficient for full speech quality; 48 kHz offers no benefit for voice
ARCHIVE_SAMPLE_RATE = 24000

# Opus encoder supported sample rates for speech archiving
# Keep this constant exported for tests/documentation even though the rounding
# helper now lives in archive_ffmpeg.py.
OPUS_SUPPORTED_RATES = [8000, 12000, 16000, 24000]

# File extensions by format
FORMAT_EXTENSIONS: dict[str, str] = {"opus": ".webm", "m4a": ".m4a"}

# The AAC copy of an Opus archive sits next to it with this extension.
AAC_COPY_EXTENSION = ".m4a"
AAC_COPY_PATH_COLUMN = "Compressed AAC Path"


# =============================================================================
# Dataclasses
# =============================================================================


@dataclass(frozen=True)
class CompressedEntry:
    """Successfully compressed audio file."""

    audio_hash: str
    source: Path
    compressed: Path
    format: str  # "opus" or "m4a"
    bitrate_kbps: int
    source_size_bytes: int
    compressed_size_bytes: int
    compression_ratio: float
    duration_seconds: float
    added_at: str | None = None  # ISO 8601 timestamp when record was added
    aac_path: Path | None = None  # AAC-in-MP4 copy of an Opus archive
    aac_size_bytes: int | None = None
    aac_bitrate_kbps: int | None = None


@dataclass(frozen=True)
class ArchiveSkippedEntry:
    """Audio file that was skipped during archival."""

    audio_hash: str
    source: Path
    reason: str


@dataclass(frozen=True)
class CompressionResult:
    """Result of compressing a single audio file."""

    compressed: CompressedEntry | None
    skipped: ArchiveSkippedEntry | None
    # The Opus archive succeeded but its AAC copy did not; the row is written
    # with blank AAC columns unless a validated existing copy can be retained.
    warning: str | None = None


@dataclass
class ArchiveRequest:
    csv: Path | None = None
    output_dir: Path | None = None
    format: str = "opus"
    quality: str = "low"
    bitrate: int | None = None
    stereo: bool = False
    limit: int | None = None
    continue_on_error: bool = False
    overwrite: bool = False
    parallel: int | None = None
    ffmpeg_binary: Path | str = Path("ffmpeg")
    ffprobe_binary: Path | str = Path("ffprobe")
    no_symlink: bool = False
    # Write an AAC-in-MP4 copy next to each Opus archive (ignored for m4a).
    aac_copy: bool = True
    # Only add the AAC copy to rows already in the archived manifest.
    backfill_aac: bool = False

    @classmethod
    def from_args(
        cls,
        args: argparse.Namespace | "ArchiveRequest",
    ) -> "ArchiveRequest":
        if isinstance(args, cls):
            return args
        return cls(
            csv=getattr(args, "csv", None),
            output_dir=getattr(args, "output_dir", None),
            format=getattr(args, "format", "opus"),
            quality=getattr(args, "quality", "low"),
            bitrate=getattr(args, "bitrate", None),
            stereo=bool(getattr(args, "stereo", False)),
            limit=getattr(args, "limit", None),
            continue_on_error=bool(getattr(args, "continue_on_error", False)),
            overwrite=bool(getattr(args, "overwrite", False)),
            parallel=getattr(args, "parallel", None),
            ffmpeg_binary=getattr(args, "ffmpeg_binary", Path("ffmpeg")),
            ffprobe_binary=getattr(args, "ffprobe_binary", Path("ffprobe")),
            no_symlink=bool(getattr(args, "no_symlink", False)),
            aac_copy=not bool(getattr(args, "no_aac", False)),
            backfill_aac=bool(getattr(args, "backfill_aac", False)),
        )


# =============================================================================
# Manifest Writer
# =============================================================================


class ArchivedManifestWriter:
    """Thread-safe CSV writer for archived audio manifest.

    Every write takes the manifest lock and reopens the file, so rows land in
    the current file even after `--backfill-aac` has replaced it, and a
    backfill never rewrites the file between a row's read and its append.
    """

    FIELDNAMES = [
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
        AAC_COPY_PATH_COLUMN,
        "Compressed AAC Size (bytes)",
        "Compressed AAC Bitrate (kbps)",
    ]

    def __init__(self, path: Path, append: bool = False) -> None:
        """Initialize the manifest writer.

        Args:
            path: Path to the CSV file.
            append: If True and file exists, append without writing header.
                Existing files must already use the current manifest schema.
        """
        self.lock = threading.Lock()
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with manifest_lock(path):
            if append and path.exists():
                require_csv_columns(_read_header(path), self.FIELDNAMES, path=path)
            else:
                with path.open("w", newline="", encoding="utf-8") as handle:
                    csv.DictWriter(
                        handle, fieldnames=self.FIELDNAMES, quoting=csv.QUOTE_MINIMAL
                    ).writeheader()

    def write_entry(self, entry: CompressedEntry) -> None:
        """Append a compressed file entry to the manifest."""
        with self.lock, manifest_lock(self.path):
            fieldnames = _read_header(self.path)
            require_csv_columns(fieldnames, self.FIELDNAMES, path=self.path)
            with self.path.open("a", newline="", encoding="utf-8") as handle:
                writer = csv.DictWriter(
                    handle, fieldnames=fieldnames, quoting=csv.QUOTE_MINIMAL, restval=""
                )
                writer.writerow(manifest_row(entry))

    def close(self) -> None:
        """Nothing to release: every write opens and closes the file."""


def manifest_lock(path: Path) -> AbstractContextManager[None]:
    """Hold the archived manifest's lock while reading or changing it.

    Taken by the archive writer for each appended row, by `--backfill-aac`
    for each rewrite and by `catalog remove`, so none of them loses another's
    rows, whether the archive runs from an upload, a manual `run-pipeline` or
    `catalog archive`. It is only held for one file operation, so an upload
    never waits for a whole backfill.
    """
    return rewrite_lock(path)


@contextmanager
def catalog_ingest_lock(archived_csv_path: Path) -> Iterator[None]:
    """Hold the catalog's ingest lock, the one admin uploads take.

    The upload flow (besedy/lib/prefect_jobs/flows/ingest_recording.py) holds
    `<catalogs>/.ingest-<catalog_id>.lock` around its whole `run-pipeline`.
    An ingest worker running a release from before `manifest_lock` keeps the
    manifest open for appends for that whole time, so a backfill that replaced
    the file then would lose the upload's row; taking this lock around each
    backfill record keeps even that worker safe. Held for one record at a
    time, it makes the backfill wait only while an upload is in its pipeline.
    """
    target = archived_csv_path.resolve()
    catalog_id = extract_timestamp_from_archived_catalog(target)
    if not catalog_id:
        yield
        return
    with (target.parent / f".ingest-{catalog_id}.lock").open("a+") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _read_header(path: Path) -> list[str]:
    with path.open("r", encoding="utf-8", newline="") as f:
        return next(csv.reader(f), [])


def manifest_row(entry: CompressedEntry) -> dict[str, str | int]:
    """The manifest columns for one archived file."""
    return {
        "Hash": entry.audio_hash,
        "Original Path": str(entry.source),
        "Compressed Path": str(entry.compressed),
        "Format": entry.format,
        "Bitrate (kbps)": entry.bitrate_kbps,
        "Original Size (bytes)": entry.source_size_bytes,
        "Compressed Size (bytes)": entry.compressed_size_bytes,
        "Compression Ratio": f"{entry.compression_ratio:.1f}",
        "Duration": format_duration(entry.duration_seconds),
        "added_at": entry.added_at or "",
        **aac_manifest_values(entry.aac_path, entry.aac_size_bytes, entry.aac_bitrate_kbps),
    }


def aac_manifest_values(
    aac_path: Path | None, size_bytes: int | None, bitrate_kbps: int | None
) -> dict[str, str | int]:
    """The AAC-copy columns; empty when there is no copy."""
    return {
        AAC_COPY_PATH_COLUMN: str(aac_path) if aac_path else "",
        "Compressed AAC Size (bytes)": size_bytes if size_bytes is not None else "",
        "Compressed AAC Bitrate (kbps)": bitrate_kbps if bitrate_kbps is not None else "",
    }


def _read_manifest(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    with path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        return list(reader.fieldnames or []), list(reader)


def _write_manifest_atomically(
    path: Path, fieldnames: list[str], rows: Iterable[dict[str, str]]
) -> None:
    # atomic_path keeps the file mode, writes through a symlinked manifest to
    # its target, and fsyncs before the rename.
    with atomic_path(path) as temp:
        with temp.open("w", encoding="utf-8", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames, quoting=csv.QUOTE_MINIMAL)
            writer.writeheader()
            for row in rows:
                writer.writerow({name: row.get(name, "") for name in fieldnames})


def update_manifest_rows(path: Path, updates: dict[str, dict[str, str | int]]) -> int:
    """Set columns on manifest rows by hash, atomically; return rows changed."""
    with manifest_lock(path):
        existing, rows = _read_manifest(path)
        require_csv_columns(existing, ArchivedManifestWriter.FIELDNAMES, path=path)
        fieldnames = ArchivedManifestWriter.FIELDNAMES
        changed = 0
        for row in rows:
            values = updates.get((row.get("Hash") or "").strip())
            if values:
                row.update({name: str(value) for name, value in values.items()})
                changed += 1
        _write_manifest_atomically(path, fieldnames, rows)
        return changed


# =============================================================================
# Core Compression Logic
# =============================================================================


@dataclass(frozen=True)
class PreparedSource:
    """Everything both encoders need from one source, computed once."""

    temp_wav: Path
    measured: dict[str, str]
    apply_declipping: bool
    input_bitrate: int | None
    capped_sample_rate: int


def prepare_source(
    row: CsvAudioRow,
    source: Path,
    *,
    ffmpeg_binary: str,
    ffprobe_binary: str,
) -> tuple[PreparedSource | None, str | None]:
    """Probe, measure and decode a source to a temp WAV.

    The caller owns ``temp_wav`` and must delete it. On failure returns
    ``(None, reason)`` and leaves no temp file behind.
    """
    try:
        with verified_source(source, row.audio_hash, ffmpeg_binary) as snapshot:
            return _prepare_snapshot(row, snapshot, ffmpeg_binary, ffprobe_binary)
    except (OSError, ValueError) as exc:
        return None, str(exc)


def _prepare_snapshot(
    row: CsvAudioRow, source: Path, ffmpeg_binary: str, ffprobe_binary: str
) -> tuple[PreparedSource | None, str | None]:
    # Probe input bitrate and sample rate for capping (never upconvert)
    input_bitrate = probe_input_bitrate(source, ffprobe_binary)
    input_sample_rate = probe_input_sample_rate(source, ffprobe_binary)

    # Cap sample rate: don't upsample low-quality sources
    capped_sample_rate = min(input_sample_rate or ARCHIVE_SAMPLE_RATE, ARCHIVE_SAMPLE_RATE)

    # Get loudness data (use pre-computed if available, else analyze)
    if row.integrated_loudness_lufs and row.true_peak_db and row.loudness_range_lu:
        # Use pre-computed loudness from catalog (skip first-pass analysis)
        measured = {
            "input_i": row.integrated_loudness_lufs,
            "input_lra": row.loudness_range_lu,
            "input_tp": row.true_peak_db,
            "input_thresh": row.input_thresh or "-70.0",
            "target_offset": row.target_offset or "0.0",
        }
    else:
        # Fall back to first-pass analysis
        analyzed, error = analyze_loudness(source, ffmpeg_binary)
        if error:
            return None, error
        assert analyzed is not None
        measured = analyzed

    # Determine if declipping is needed (same logic as stage-audio)
    # Use true_peak from measured data to detect clipping
    apply_declipping = needs_declipping(measured.get("input_tp"), threshold=DECLIP_THRESHOLD_DBTP)

    # Decode source to temp WAV (handles corruption gracefully)
    # This prevents loudnorm filter issues with corrupted MP3 frames that cause
    # audio loss at the end of files.
    temp_fd, temp_path_str = tempfile.mkstemp(suffix=".wav", prefix="archive_")
    temp_wav = Path(temp_path_str)
    # Close the file descriptor - decode_to_temp_wav will write to the path
    os.close(temp_fd)
    try:
        ok, decode_error = decode_to_temp_wav(source, temp_wav, ffmpeg_binary=ffmpeg_binary)
    except Exception as exc:
        temp_wav.unlink(missing_ok=True)
        return None, f"decode failed: {exc}"
    if not ok:
        temp_wav.unlink(missing_ok=True)
        return None, f"decode failed: {decode_error}"

    return (
        PreparedSource(
            temp_wav=temp_wav,
            measured=measured,
            apply_declipping=apply_declipping,
            input_bitrate=input_bitrate,
            capped_sample_rate=capped_sample_rate,
        ),
        None,
    )


def aac_vbr_mode(quality: str, input_bitrate: int | None) -> int:
    """VBR mode for the quality preset, capped to the source (never upconvert)."""
    vbr_mode = M4A_VBR_MODES[quality]
    # VBR 3 ≈ 48-56 kbps, VBR 4 ≈ 64-72 kbps, VBR 5 ≈ 96-112 kbps
    if input_bitrate:
        if input_bitrate < 50:
            vbr_mode = min(vbr_mode, 3)
        elif input_bitrate < 80:
            vbr_mode = min(vbr_mode, 4)
    return vbr_mode


def _run_ffmpeg(cmd: list[str], output_path: Path) -> str | None:
    """Encode into a candidate; remove partial output on failure."""
    try:
        result = subprocess.run(cmd, capture_output=True)
    except Exception as exc:
        output_path.unlink(missing_ok=True)
        return f"compression failed: {exc}"
    if result.returncode != 0:
        output_path.unlink(missing_ok=True)
        stderr = result.stderr.decode("utf-8", errors="replace")
        return f"ffmpeg failed: {stderr[:200]}"
    return None


def _encode_m4a(
    prepared: PreparedSource,
    output_path: Path,
    *,
    vbr_mode: int,
    stereo: bool,
    ffmpeg_binary: str,
    use_fdk: bool,
) -> str | None:
    """Encode AAC in MP4 from the prepared source; return the error, if any."""
    # M4A/AAC supports any sample rate, use capped rate directly
    cmd = build_m4a_command(
        prepared.temp_wav,
        output_path,
        prepared.measured,
        vbr_mode,
        prepared.capped_sample_rate,
        stereo,
        ffmpeg_binary,
        use_fdk,
        apply_declipping=prepared.apply_declipping,
    )
    return _run_ffmpeg(cmd, output_path)


def _measured_kbps(size_bytes: int, duration_seconds: float) -> int | None:
    if duration_seconds <= 0:
        return None
    return round(size_bytes * 8 / duration_seconds / 1000)


def _archive_output_metadata(
    path: Path, *, codec: str, expected_duration: float, ffprobe_binary: str
) -> tuple[int, float]:
    """Validate an encoded candidate (or retained copy) before advertising it."""
    size = path.stat().st_size
    if size <= 0:
        raise RuntimeError(f"Archive output is empty: {path}")
    info = probe_audio_file(path, ffprobe_binary=ffprobe_binary)
    if info.codec != codec:
        raise RuntimeError(f"Archive output has codec {info.codec}, expected {codec}: {path}")
    validate_audio_duration(info.duration_seconds, expected_duration)
    return size, info.duration_seconds


def compress_audio_file(
    row: CsvAudioRow,
    output_path: Path,
    *,
    format: str,
    quality: str,
    stereo: bool,
    ffmpeg_binary: str,
    ffprobe_binary: str,
    use_fdk: bool,
    force: bool = False,
    bitrate_override: int | None = None,
    aac_output_path: Path | None = None,
) -> CompressionResult:
    """Compress into validated candidates, retaining live files until publication.

    The optional AAC copy uses the same decoded source. Its ordinary failure
    keeps the new Opus and any validated old AAC. Interruption during encoding
    publishes neither candidate. The two renames and later manifest update are
    independent, rather than one transaction.
    """
    source = Path(row.full_path)
    audio_hash = row.audio_hash
    if not source.exists():
        return CompressionResult(None, ArchiveSkippedEntry(audio_hash, source, "source file not found"))
    if (output_path.exists() or output_path.is_symlink()) and not force:
        return CompressionResult(None, ArchiveSkippedEntry(audio_hash, source, "output already exists"))

    source_size = source.stat().st_size
    prepared, error = prepare_source(
        row, source, ffmpeg_binary=ffmpeg_binary, ffprobe_binary=ffprobe_binary
    )
    if prepared is None:
        return CompressionResult(None, ArchiveSkippedEntry(audio_hash, source, error or ""))

    aac_size: int | None = None
    aac_duration: float | None = None
    aac_warning: str | None = None
    try:
        decoded_duration = measure_audio_duration_seconds(
            prepared.temp_wav, ffprobe_binary=ffprobe_binary
        )
        # Replace a symlink entry as the old force-unlink path did; never encode
        # through it or alter the file it points at.
        with atomic_path(output_path, follow_symlinks=False, replace_symlink=True) as candidate:
            if format == "opus":
                target_bitrate = bitrate_override if bitrate_override else OPUS_BITRATES[quality]
                effective_bitrate = min(prepared.input_bitrate or target_bitrate, target_bitrate)
                effective_sample_rate = nearest_opus_sample_rate(prepared.capped_sample_rate)
                cmd = build_opus_command(
                    prepared.temp_wav,
                    candidate,
                    prepared.measured,
                    effective_bitrate,
                    effective_sample_rate,
                    stereo,
                    ffmpeg_binary,
                    apply_declipping=prepared.apply_declipping,
                )
                error = _run_ffmpeg(cmd, candidate)
            else:
                vbr_mode = aac_vbr_mode(quality, prepared.input_bitrate)
                error = _encode_m4a(
                    prepared,
                    candidate,
                    vbr_mode=vbr_mode,
                    stereo=stereo,
                    ffmpeg_binary=ffmpeg_binary,
                    use_fdk=use_fdk,
                )
                effective_bitrate = {2: 40, 3: 52, 4: 68, 5: 104}.get(vbr_mode, 68)
            if error:
                raise RuntimeError(error)
            compressed_size, _ = _archive_output_metadata(
                candidate,
                codec="opus" if format == "opus" else "aac",
                expected_duration=decoded_duration,
                ffprobe_binary=ffprobe_binary,
            )
            if format == "opus" and aac_output_path is not None:
                try:
                    with atomic_path(
                        aac_output_path, follow_symlinks=False, replace_symlink=True
                    ) as aac_candidate:
                        aac_error = _encode_m4a(
                            prepared,
                            aac_candidate,
                            vbr_mode=AAC_COPY_VBR_MODE,
                            stereo=stereo,
                            ffmpeg_binary=ffmpeg_binary,
                            use_fdk=use_fdk,
                        )
                        if aac_error:
                            raise RuntimeError(aac_error)
                        aac_size, aac_duration = _archive_output_metadata(
                            aac_candidate,
                            codec="aac",
                            expected_duration=decoded_duration,
                            ffprobe_binary=ffprobe_binary,
                        )
                except (OSError, RuntimeError, ValueError) as exc:
                    aac_warning = f"aac copy {exc}"
                    try:
                        aac_size, aac_duration = _archive_output_metadata(
                            aac_output_path,
                            codec="aac",
                            expected_duration=decoded_duration,
                            ffprobe_binary=ffprobe_binary,
                        )
                    except (OSError, RuntimeError, ValueError):
                        aac_size = aac_duration = None
    except (OSError, RuntimeError, ValueError) as exc:
        return CompressionResult(None, ArchiveSkippedEntry(audio_hash, source, str(exc)))
    finally:
        prepared.temp_wav.unlink(missing_ok=True)

    return CompressionResult(
        compressed=CompressedEntry(
            audio_hash=audio_hash,
            source=source,
            compressed=output_path,
            format=format,
            bitrate_kbps=effective_bitrate,
            source_size_bytes=source_size,
            compressed_size_bytes=compressed_size,
            compression_ratio=source_size / compressed_size,
            duration_seconds=row.duration_seconds or 0.0,
            added_at=row.added_at,
            aac_path=aac_output_path if aac_size is not None else None,
            aac_size_bytes=aac_size,
            aac_bitrate_kbps=(
                _measured_kbps(aac_size, aac_duration)
                if aac_size is not None and aac_duration is not None
                else None
            ),
        ),
        skipped=None,
        warning=aac_warning,
    )


@dataclass(frozen=True)
class AacBackfillResult:
    """Outcome of adding the AAC copy to one already archived row."""

    audio_hash: str
    values: dict[str, str | int] | None
    skipped: ArchiveSkippedEntry | None


def backfill_aac_copy(
    row: CsvAudioRow,
    compressed_path: Path,
    *,
    stereo: bool,
    ffmpeg_binary: str,
    ffprobe_binary: str,
    use_fdk: bool,
) -> AacBackfillResult:
    """Encode the AAC copy for an existing Opus archive, next to it.

    Uses the same source, loudness values and declip decision as a fresh
    archive, at the copy's fixed VBR mode (``AAC_COPY_VBR_MODE``).
    """
    source = Path(row.full_path)
    audio_hash = row.audio_hash
    if not source.exists():
        return AacBackfillResult(
            audio_hash, None, ArchiveSkippedEntry(audio_hash, source, "source file not found")
        )
    aac_path = compressed_path.with_suffix(AAC_COPY_EXTENSION)
    prepared, error = prepare_source(
        row, source, ffmpeg_binary=ffmpeg_binary, ffprobe_binary=ffprobe_binary
    )
    if prepared is None:
        return AacBackfillResult(audio_hash, None, ArchiveSkippedEntry(audio_hash, source, error or ""))
    try:
        decoded_duration = measure_audio_duration_seconds(
            prepared.temp_wav, ffprobe_binary=ffprobe_binary
        )
        _archive_output_metadata(
            compressed_path,
            codec="opus",
            expected_duration=decoded_duration,
            ffprobe_binary=ffprobe_binary,
        )
        with atomic_path(aac_path, follow_symlinks=False, replace_symlink=True) as candidate:
            error = _encode_m4a(
                prepared,
                candidate,
                vbr_mode=AAC_COPY_VBR_MODE,
                stereo=stereo,
                ffmpeg_binary=ffmpeg_binary,
                use_fdk=use_fdk,
            )
            if error:
                raise RuntimeError(error)
            size, duration = _archive_output_metadata(
                candidate,
                codec="aac",
                expected_duration=decoded_duration,
                ffprobe_binary=ffprobe_binary,
            )
    except (OSError, RuntimeError, ValueError) as exc:
        return AacBackfillResult(
            audio_hash, None, ArchiveSkippedEntry(audio_hash, source, f"aac copy {exc}")
        )
    finally:
        prepared.temp_wav.unlink(missing_ok=True)
    return AacBackfillResult(
        audio_hash, aac_manifest_values(aac_path, size, _measured_kbps(size, duration)), None
    )


# =============================================================================
# Archive CSV Helpers
# =============================================================================


def load_archived_hashes(csv_path: Path) -> set[str]:
    """Load audio content hashes that have already been archived.

    Args:
        csv_path: Path to the archived CSV file.

    Returns:
        Set of audio hashes from the CSV (empty if the file does not exist
        or has no header).

    Raises:
        ValueError: If the file exists but cannot be read, or its header has
            no 'Hash' column. Treating it as empty would truncate it and
            re-encode every recording.
    """
    hashes: set[str] = set()
    try:
        with csv_path.open("r", encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f)
            if reader.fieldnames is not None and "Hash" not in reader.fieldnames:
                raise ValueError(
                    f"Archived CSV {csv_path} has no 'Hash' column "
                    f"(found: {list(reader.fieldnames)})"
                )
            for row in reader:
                hash_value = (row.get("Hash") or "").strip()
                if hash_value:
                    hashes.add(hash_value)
    except FileNotFoundError:
        return hashes
    except (OSError, UnicodeDecodeError, csv.Error) as exc:
        raise ValueError(f"Cannot read archived CSV {csv_path}: {exc}") from exc

    return hashes


def infer_output_dir_from_archived_csv(csv_path: Path) -> tuple[Path | None, str | None]:
    """Infer output directory from archived CSV filename and audio_artifacts_root.

    Uses the timestamp from the CSV name to construct the archive directory path.
    Falls back to finding common root of compressed paths if that fails.

    Args:
        csv_path: Path to the archived CSV file.

    Returns:
        Tuple of (output_dir, error_message). If successful, error is None.
    """
    if not csv_path.exists():
        return None, None

    # Try to extract timestamp from CSV name and construct path
    # CSV name pattern: audio_catalog_YYYYMMDD_HHMMSS_loudness_archived.csv
    timestamp = extract_timestamp_from_archived_catalog(csv_path)
    default_root = resolve_audio_artifacts_root() / f"audio_archived_{timestamp}" if timestamp else None
    if default_root is not None and default_root.exists():
        return default_root, None

    # Fallback: find common root from compressed paths (handles edge cases)
    try:
        compressed_paths: list[Path] = []
        with csv_path.open("r", encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                compressed = row.get("Compressed Path", "").strip()
                if compressed:
                    compressed_paths.append(Path(compressed))

        if not compressed_paths:
            return None, f"No compressed paths found in {csv_path}"

        # Find common root of all compressed paths (use parent dirs to avoid files)
        parent_dirs = [p.parent for p in compressed_paths]
        common = Path(os.path.commonpath([str(p) for p in parent_dirs]))

        # A lost archive can have all its entries under one Scan Root
        # subdirectory. compute_output_path will add that subdirectory again.
        if default_root is not None and common.is_relative_to(default_root):
            return default_root, None
        return common, None

    except Exception as exc:
        return None, f"Failed to read archived CSV {csv_path}: {exc}"


def compute_output_path(
    source_path: Path,
    scan_root: str | None,
    output_dir: Path,
    extension: str,
    audio_hash: str,
) -> Path:
    """Compute output path relative to the file's own Scan Root with hash suffix.

    Each file is placed by its own catalog row, so where it lands never depends
    on the other files in the catalog. A source outside its Scan Root, or a row
    without one, is placed directly under ``output_dir``.

    Args:
        source_path: Absolute path to the source file.
        scan_root: The row's ``Scan Root`` value (may be empty or None).
        output_dir: Directory where compressed files will be stored.
        extension: File extension for the output file (e.g., ".webm").
        audio_hash: Content hash of the source file (first 8 chars used in filename).

    Returns:
        Output path preserving directory structure relative to scan_root,
        with 8-character hash suffix to prevent filename collisions.

    Example:
        source_path: /srv/besedy/recordings/folder/file.mp3
        scan_root:   /srv/besedy/recordings
        output_dir:  /srv/besedy/archive
        audio_hash:      2cb6f452b62cb491...
        → output:    /srv/besedy/archive/folder/file_2cb6f452.webm
    """
    source_abs = source_path.resolve()
    relative = Path(source_abs.name)
    if scan_root:
        root = Path(scan_root).expanduser().resolve()
        if source_abs.is_relative_to(root) and source_abs != root:
            relative = source_abs.relative_to(root)
    output_base = output_dir / relative
    # Add 8-char hash suffix to prevent collisions from same-name files
    new_name = f"{output_base.stem}_{audio_hash[:8]}{extension}"
    return output_base.parent / new_name


# =============================================================================
# Parser Registration
# =============================================================================


def register_parser(
    subparsers: argparse._SubParsersAction,  # type: ignore[type-arg]
    formatter_class: type[argparse.HelpFormatter],
) -> argparse.ArgumentParser:
    """Register the 'archive' subparser."""
    from pathlib import Path

    parser = subparsers.add_parser(
        "archive",
        help="Compress audio for archival (up to 90%% space savings)",
        description="""\
Creates space-efficient archived copies using modern codecs:
  opus (default)  Best compression for speech, WebM container, plus an
                  AAC-in-MP4 copy for iOS Safari (skip with --no-aac)
  m4a             AAC codec, better compatibility

Includes EBU R128 loudness normalization for consistent playback volume.

Example:
  catalog archive                              # Default: opus, low quality
  catalog archive --format m4a --quality high  # AAC for music
  catalog archive --bitrate 48                 # Custom bitrate
  catalog archive --backfill-aac               # Add AAC copies to an existing archive
""",
        formatter_class=formatter_class,
    )
    parser.add_argument(
        "--csv",
        type=Path,
        default=None,
        help="Source catalog CSV. Default: audio_catalog_loudness.csv (uses pre-computed loudness to skip first-pass analysis).",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=None,
        help="Directory for compressed audio files. Default: <audio_artifacts_root>/audio_archived_<timestamp>/.",
    )
    parser.add_argument(
        "--format",
        choices=["opus", "m4a"],
        default="opus",
        help="Output codec. opus: best compression for speech (WebM container). m4a: wider compatibility (AAC codec).",
    )
    parser.add_argument(
        "--quality",
        choices=["low", "medium", "high", "max"],
        default="low",
        help="Quality preset. For speech recordings: 'low' (32kbps) is sufficient. For music or archival: 'high' or 'max'. Bitrates: low=32, medium=48, high=64, max=96 kbps.",
    )
    parser.add_argument(
        "--bitrate",
        type=int,
        default=None,
        help="Custom bitrate in kbps. Overrides --quality. Common values: 32 (speech), 64 (high-quality speech), 96+ (music).",
    )
    parser.add_argument(
        "--stereo",
        action="store_true",
        help="Preserve stereo channels. By default, converts to mono (halves file size, fine for speech).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Process only first N files. Useful for testing or processing in batches.",
    )
    parser.add_argument(
        "--continue-on-error",
        action="store_true",
        help="Skip problematic files instead of aborting the entire run.",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Overwrite existing output files. Useful for re-processing partial or corrupted files.",
    )
    parser.add_argument(
        "--parallel",
        type=int,
        default=None,
        help="Parallel compression workers. Default: half of CPU cores.",
    )
    parser.add_argument(
        "--ffmpeg-binary",
        type=Path,
        default=Path("ffmpeg"),
        help="Path to ffmpeg executable.",
    )
    parser.add_argument(
        "--ffprobe-binary",
        type=Path,
        default=Path("ffprobe"),
        help="Path to ffprobe executable (for bitrate detection).",
    )
    parser.add_argument(
        "--no-symlink",
        action="store_true",
        help="Do not create or update symlinks (archived catalog/audio).",
    )
    parser.add_argument(
        "--no-aac",
        action="store_true",
        help="Opus only: do not write the AAC-in-MP4 copy next to each archive.",
    )
    parser.add_argument(
        "--backfill-aac",
        action="store_true",
        help=(
            "Add the AAC-in-MP4 copy to Opus rows already in the archived manifest "
            "that lack a valid copy, encoding from the same source, then update the manifest. "
            "With --overwrite, re-encode existing copies too."
        ),
    )
    parser.set_defaults(func=handle_archive)
    return parser


# =============================================================================
# Main Handler
# =============================================================================


def select_aac_encoder(ffmpeg_binary: str) -> bool:
    """True when libfdk_aac is available; otherwise the built-in encoder is used."""
    if check_encoder_available(ffmpeg_binary, "libfdk_aac"):
        print("Using libfdk_aac encoder for AAC")
        return True
    print("Note: libfdk_aac not available, using built-in AAC encoder")
    return False


def run_aac_backfill(
    request: ArchiveRequest,
    rows: list[CsvAudioRow],
    archived_csv_path: Path,
) -> int:
    """Add the AAC copy to already archived Opus rows, updating the manifest.

    Each copy is written next to its WebM from the row's source in the
    loudness catalog, and recorded in the manifest as soon as it finishes, so
    an interrupted run keeps what it did. Each record takes the catalog's
    ingest lock and the manifest lock only for that one rewrite (see
    `catalog_ingest_lock` and `manifest_lock`).
    """
    if not archived_csv_path.exists():
        print(f"Error: no archived manifest to backfill: {archived_csv_path}", file=sys.stderr)
        return 1

    try:
        ffmpeg_binary = resolve_audio_executable(str(request.ffmpeg_binary))
        ffprobe_binary = resolve_audio_executable(str(request.ffprobe_binary))
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    try:
        with manifest_lock(archived_csv_path):
            columns, manifest_rows = _read_manifest(archived_csv_path)
            require_csv_columns(columns, ArchivedManifestWriter.FIELDNAMES, path=archived_csv_path)
    except (OSError, ValueError, csv.Error) as exc:
        print(f"Error: cannot read {archived_csv_path}: {exc}", file=sys.stderr)
        return 1
    use_fdk = select_aac_encoder(ffmpeg_binary)
    jobs, skipped = _select_backfill_jobs(request, rows, manifest_rows)
    return _run_backfill_jobs(
        request, jobs, skipped, archived_csv_path, ffmpeg_binary, ffprobe_binary, use_fdk
    )


def _select_backfill_jobs(
    request: ArchiveRequest,
    rows: list[CsvAudioRow],
    manifest_rows: list[dict[str, str]],
) -> tuple[list[tuple[CsvAudioRow, Path]], list[ArchiveSkippedEntry]]:
    source_hashes = {row.audio_hash for row in rows}
    rows_by_hash = {row.audio_hash: row for row in rows[: request.limit]}
    jobs: list[tuple[CsvAudioRow, Path]] = []
    skipped: list[ArchiveSkippedEntry] = []
    queued: set[str] = set()
    for manifest_row in manifest_rows:
        audio_hash = (manifest_row.get("Hash") or "").strip()
        compressed = (manifest_row.get("Compressed Path") or "").strip()
        # Only Opus archives (.webm) get a copy; never replace an .m4a archive.
        if not audio_hash or not compressed or Path(compressed).suffix != ".webm":
            continue
        if (manifest_row.get("Format") or "opus").strip().lower() != "opus":
            continue
        # A resumed --overwrite run can list a hash twice; encoding it twice
        # at once would have two ffmpeg processes write the same file.
        if audio_hash in queued:
            continue
        if not request.overwrite and aac_copy_present(manifest_row):
            continue
        row = rows_by_hash.get(audio_hash)
        # Membership uses the full catalog, so --limit excludes known rows
        # without hiding archive rows whose source catalog entry is missing.
        if row is None and audio_hash in source_hashes:
            continue
        compressed_path = Path(compressed)
        if row is None or not compressed_path.is_file():
            reason = "not in source catalog" if row is None else "archive file not found"
            skipped.append(ArchiveSkippedEntry(audio_hash, compressed_path, reason))
            continue
        queued.add(audio_hash)
        jobs.append((row, compressed_path))
    return jobs, skipped


def _run_backfill_jobs(
    request: ArchiveRequest,
    jobs: list[tuple[CsvAudioRow, Path]],
    skipped: list[ArchiveSkippedEntry],
    archived_csv_path: Path,
    ffmpeg_binary: str,
    ffprobe_binary: str,
    use_fdk: bool,
) -> int:
    print(f"\nAdding AAC copies to {len(jobs)} archived files in {archived_csv_path.name}")
    for skip in skipped:
        print(f"  skipped {skip.audio_hash[:8]}: {skip.reason} ({skip.source})")

    added = 0

    def record(index: int, future: Future[AacBackfillResult], position: int) -> None:
        nonlocal added
        row, compressed_path = jobs[index]
        try:
            result = future.result()
        except HashDecoderMismatchError:
            raise
        except Exception as exc:  # one broken job must not end the run
            result = AacBackfillResult(
                row.audio_hash,
                None,
                ArchiveSkippedEntry(row.audio_hash, compressed_path, f"exception: {exc}"),
            )
        if result.values is not None:
            # Record each copy as it finishes: an interrupted run keeps
            # every copy it made.
            with catalog_ingest_lock(archived_csv_path):
                changed = update_manifest_rows(archived_csv_path, {result.audio_hash: result.values})
            if changed:
                added += 1
                print(f"  [{position}/{len(jobs)}] {result.values[AAC_COPY_PATH_COLUMN]}")
                return
            # The row left the manifest while the copy was encoding (a
            # `catalog remove`); do not leave its copy behind.
            Path(str(result.values[AAC_COPY_PATH_COLUMN])).unlink(missing_ok=True)
            result = AacBackfillResult(
                row.audio_hash,
                None,
                ArchiveSkippedEntry(row.audio_hash, compressed_path, "no longer in the manifest"),
            )
        if result.skipped is not None:
            skipped.append(result.skipped)
            print(
                f"  [{position}/{len(jobs)}] skipped {result.audio_hash[:8]}: {result.skipped.reason}"
            )

    if jobs:
        workers = request.parallel or min(max(1, detect_logical_cpus()), len(jobs))
        executor = ThreadPoolExecutor(max_workers=workers)
        futures = [
            executor.submit(
                backfill_aac_copy,
                row,
                compressed_path,
                stereo=request.stereo,
                ffmpeg_binary=ffmpeg_binary,
                ffprobe_binary=ffprobe_binary,
                use_fdk=use_fdk,
            )
            for row, compressed_path in jobs
        ]
        index_of = {future: index for index, future in enumerate(futures)}
        try:
            for position, future in enumerate(as_completed(futures), start=1):
                record(index_of[future], future, position)
        except KeyboardInterrupt:
            # Ctrl-C also reaches the ffmpeg processes (same process group),
            # so the copies being encoded stop too and remove their partial
            # files. Every copy recorded so far stays; a re-run does the rest.
            queued = sum(future.cancel() for future in futures)
            print(
                f"\nInterrupted after {added} copies: {queued} queued copies not started; "
                "copies being encoded were stopped. Run --backfill-aac again to finish."
            )
            executor.shutdown(wait=False, cancel_futures=True)
            raise
        executor.shutdown(wait=True)

    print(f"\n  AAC copies added: {added}")
    print(f"  Skipped:          {len(skipped)}")
    print(f"  Manifest:         {archived_csv_path}")
    return EXIT_ROWS_SKIPPED if skipped else 0


def handle_archive(
    args: argparse.Namespace | ArchiveRequest,
) -> int:
    """Compress audio files to distribution format with normalization."""
    request = ArchiveRequest.from_args(args)
    # Missing manifest rows should be recomputed even if outputs exist.
    force_existing = True
    # 1. Resolve input catalog
    try:
        csv_path = resolve_catalog_csv(
            request.csv,
            purpose="archive",
            default_symlink=get_default_loudness_symlink(),
        )
    except FileNotFoundError as exc:
        print(exc, file=sys.stderr)
        return 1

    # 2. Load rows
    try:
        rows = load_audio_rows(
            csv_path,
            require_duration=True,
            limit=None if request.backfill_aac else request.limit,
        )
    except ValueError as exc:
        print(f"Error while reading {csv_path}: {exc}", file=sys.stderr)
        return 1

    if request.limit == 0 or (not rows and not request.backfill_aac):
        print(f"No rows found in {csv_path}.")
        return 0

    # 3. Derive output CSV path from input CSV (follow stage-audio pattern)
    archived_csv_path = csv_path.with_name(f"{csv_path.stem}_archived.csv")

    # 4. Load existing state if resuming
    try:
        already_archived = load_archived_hashes(archived_csv_path)
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    is_resume = bool(already_archived)

    if request.backfill_aac:
        return run_aac_backfill(request, rows, archived_csv_path)

    if is_resume:
        print(f"Found existing archive manifest: {archived_csv_path}")
        print(f"  Already archived: {len(already_archived)} files")

        # Validate timestamps match between source and archived CSV
        source_ts = extract_timestamp_from_loudness_catalog(csv_path.resolve())
        archived_ts = extract_timestamp_from_archived_catalog(archived_csv_path.resolve())
        if source_ts and archived_ts and source_ts != archived_ts:
            print(
                f"Error: Timestamp mismatch - source catalog ({source_ts}) "
                f"does not match archived CSV ({archived_ts})",
                file=sys.stderr,
            )
            print(
                "  This could indicate mixing archives from different pipeline runs.",
                file=sys.stderr,
            )
            return 1

    # 5. Resolve output directory
    archive_symlink: Path | None = None  # Only set for fresh runs with default path
    if is_resume:
        # Infer output directory from existing archived CSV if not provided
        if request.output_dir is None:
            output_dir, error = infer_output_dir_from_archived_csv(archived_csv_path)
            if error:
                print(f"Error: {error}", file=sys.stderr)
                return 1
            if output_dir is None:
                print(
                    "Error: Could not infer output directory from existing archive CSV",
                    file=sys.stderr,
                )
                return 1

            # Validate output directory timestamp matches source catalog
            source_ts = extract_timestamp_from_loudness_catalog(csv_path.resolve())
            if source_ts and f"audio_archived_{source_ts}" not in str(output_dir):
                print(
                    f"Error: Output directory timestamp does not match source catalog ({source_ts})",
                    file=sys.stderr,
                )
                print(f"  Output dir: {output_dir}", file=sys.stderr)
                return 1

            print(f"  Output dir (from existing): {output_dir}")
        else:
            output_dir = request.output_dir.expanduser().resolve()
    else:
        # Use explicit output_dir or default to audio_artifacts_dir
        if request.output_dir is None:
            # Extract timestamp from source catalog (preserves pipeline coherence)
            timestamp = extract_timestamp_from_loudness_catalog(csv_path.resolve())
            if not timestamp:
                print(
                    f"Error: Loudness catalog '{csv_path.name}' lacks timestamp in filename.\n"
                    "Expected format: audio_catalog_YYYYMMDD_HHMMSS_loudness.csv\n"
                    "Run 'catalog loudness' with a properly timestamped catalog.",
                    file=sys.stderr,
                )
                return 1

            artifacts_root = resolve_audio_artifacts_root()
            output_dir = artifacts_root / f"audio_archived_{timestamp}"
            if not request.no_symlink:
                archive_symlink = artifacts_root / "audio_archived"

            # Validate symlink can be created upfront
            if archive_symlink is not None:
                try:
                    validate_symlink_can_be_created(archive_symlink, description="archived audio")
                except RuntimeError as e:
                    print(f"Error: {e}", file=sys.stderr)
                    return 1
        else:
            output_dir = request.output_dir.expanduser().resolve()

    # Create output directory if needed
    if not output_dir.exists():
        output_dir.mkdir(parents=True, exist_ok=True)
        print(f"Created output directory: {output_dir}")

    # 6. Check ffmpeg/ffprobe availability
    try:
        ffmpeg_binary = resolve_audio_executable(str(request.ffmpeg_binary))
        ffprobe_binary = resolve_audio_executable(str(request.ffprobe_binary))
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    # Check encoder availability for M4A and the AAC copy
    write_aac_copy = request.format == "opus" and request.aac_copy
    use_fdk = (
        select_aac_encoder(ffmpeg_binary) if (request.format == "m4a" or write_aac_copy) else False
    )

    # A row alone cannot establish that the previously published files survived.
    reusable: set[str] = set()
    if is_resume and not request.overwrite:
        _, previous = _read_manifest(archived_csv_path)
        requested = {row.audio_hash for row in rows}
        reusable = {
            entry["Hash"] for entry in previous
            if entry["Hash"] in requested
            and archive_outputs_present(entry, require_aac=write_aac_copy)
        }
    rows_to_process = [r for r in rows if r.audio_hash not in reusable]

    if not rows_to_process:
        print("\nAll files already archived. Nothing to do.")
        print("  (Use --overwrite to reprocess existing files)")
        return 0

    skipped_count = len(rows) - len(rows_to_process)

    # 8. Pre-flight symlink validation
    need_symlink = not request.no_symlink and archived_csv_path != get_default_archived_symlink()
    if need_symlink:
        try:
            validate_symlink_can_be_created(
                get_default_archived_symlink(), description="archived catalog"
            )
        except RuntimeError as e:
            print(f"Error: {e}", file=sys.stderr)
            return 1

    # 9. Open manifest writer (append mode if resuming)
    manifest_writer = ArchivedManifestWriter(archived_csv_path, append=is_resume)

    # Create symlinks immediately (point to "current data set")
    if need_symlink:
        create_or_update_symlink(
            get_default_archived_symlink(), archived_csv_path, description="archived catalog"
        )
    if archive_symlink is not None:
        create_or_update_symlink(archive_symlink, output_dir, description="archived audio")

    # 10. Print summary
    extension = FORMAT_EXTENSIONS[request.format]
    print(f"\nArchiving {len(rows_to_process)} audio files")
    if skipped_count > 0:
        print(f"  (Skipping {skipped_count} already archived)")
    print(f"  Format: {request.format} ({extension})")
    print(f"  Quality: {request.quality}")
    print(f"  Channels: {'stereo' if request.stereo else 'mono'}")
    if request.format == "opus":
        print(f"  AAC copy: {'yes' if write_aac_copy else 'no'}")
    print(f"  Output: {output_dir}")
    print()

    # 11. Process files
    compressed: list[CompressedEntry] = []
    skipped: list[ArchiveSkippedEntry] = []
    aac_warnings: list[str] = []
    total = len(rows_to_process)

    # Use parallel processing - default to all available cores
    cpu_limit = max(1, detect_logical_cpus())
    if request.parallel:
        max_workers = request.parallel
    else:
        max_workers = min(cpu_limit, total)

    console = Console()
    console.print(f"[cyan]Using {max_workers} worker(s) for compression[/cyan]")

    try:
        with Progress(
            SpinnerColumn(),
            TextColumn("[progress.description]{task.description}"),
            BarColumn(),
            TaskProgressColumn(),
            TextColumn("{task.completed}/{task.total}"),
            TimeElapsedColumn(),
            console=console,
            transient=False,
        ) as progress:
            task = progress.add_task("Compressing audio", total=total)

            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                futures = {}
                for row in rows_to_process:
                    source = Path(row.full_path)
                    output_path = compute_output_path(
                        source, row.scan_root, output_dir, extension, row.audio_hash
                    )

                    future = executor.submit(
                        compress_audio_file,
                        row,
                        output_path,
                        format=request.format,
                        quality=request.quality,
                        stereo=request.stereo,
                        ffmpeg_binary=ffmpeg_binary,
                        ffprobe_binary=ffprobe_binary,
                        use_fdk=use_fdk,
                        force=request.overwrite or force_existing,
                        bitrate_override=request.bitrate,
                        aac_output_path=(
                            output_path.with_suffix(AAC_COPY_EXTENSION) if write_aac_copy else None
                        ),
                    )
                    futures[future] = row

                for future in as_completed(futures):
                    row = futures[future]

                    try:
                        result = future.result()
                    except HashDecoderMismatchError:
                        raise
                    except Exception as exc:
                        result = CompressionResult(
                            compressed=None,
                            skipped=ArchiveSkippedEntry(
                                row.audio_hash, Path(row.full_path), f"exception: {exc}"
                            ),
                        )

                    if result.compressed:
                        entry = result.compressed
                        compressed.append(entry)
                        if entry.audio_hash in already_archived:
                            if not update_manifest_rows(
                                archived_csv_path, {entry.audio_hash: manifest_row(entry)}
                            ):
                                raise RuntimeError(f"Archive row disappeared: {entry.audio_hash}")
                        else:
                            manifest_writer.write_entry(entry)
                        if result.warning:
                            aac_warnings.append(entry.audio_hash)
                            retry = (
                                "--backfill-aac --overwrite" if entry.aac_path else "--backfill-aac"
                            )
                            progress.console.print(
                                f"  [yellow]![/yellow] {rich_escape(entry.source.name)}: "
                                f"{rich_escape(result.warning)} (run {retry} to retry)",
                                highlight=False,
                            )
                        ratio_str = f"{entry.compression_ratio:.1f}x"
                        rel_source = rich_escape(entry.source.name)
                        rel_output = rich_escape(entry.compressed.name)
                        progress.console.print(
                            f"  [green]\u2713[/green] {rel_source} \u2192 {rel_output} ({ratio_str})",
                            highlight=False,
                        )
                    elif result.skipped:
                        skip = result.skipped
                        skipped.append(skip)
                        skip_name = rich_escape(skip.source.name)
                        skip_reason = rich_escape(skip.reason)
                        if not request.continue_on_error and skip.reason not in (
                            "output already exists",
                            "source file not found",
                        ):
                            progress.console.print(
                                f"  [red]\u2717[/red] {skip_name}: {skip_reason}",
                                highlight=False,
                            )
                            raise RuntimeError(f"Compression failed: {skip.reason}")
                        else:
                            progress.console.print(
                                f"  [yellow]\u25cb[/yellow] {skip_name}: {skip_reason}",
                                highlight=False,
                            )

                    progress.update(task, advance=1)

    except RuntimeError as exc:
        console.print(f"\n[red]Error:[/red] {exc}")
        manifest_writer.close()
        return 1
    finally:
        manifest_writer.close()

    # 12. Print summary
    print()
    print("=" * 60)
    print("Archive Summary")
    print("=" * 60)
    print(f"  Compressed: {len(compressed)}")
    print(f"  Skipped:    {len(skipped)}")
    if aac_warnings:
        print(f"  AAC copy warnings: {len(aac_warnings)} (see above for retry commands)")
    if is_resume:
        print(f"  Previously archived: {len(already_archived)}")

    if compressed:
        total_source = sum(e.source_size_bytes for e in compressed)
        total_compressed = sum(e.compressed_size_bytes for e in compressed)
        overall_ratio = total_source / total_compressed if total_compressed > 0 else 0
        print(f"  Source size:     {format_size(total_source)}")
        print(f"  Compressed size: {format_size(total_compressed)}")
        print(f"  Overall ratio:   {overall_ratio:.1f}x")

    print(f"\n  Output CSV: {archived_csv_path}")
    if need_symlink:
        print(f"  Symlink:    {get_default_archived_symlink()}")
    print()

    # Existing output satisfies the row; missing sources and encoding failures
    # leave requested work incomplete even though the command itself ran.
    has_errors = any(s.reason != "output already exists" for s in skipped)
    return EXIT_ROWS_SKIPPED if has_errors else 0
