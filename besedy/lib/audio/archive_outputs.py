"""Cheap checks of published playback files against their manifest rows."""

from collections.abc import Mapping
from pathlib import Path


def _output_problem(row: Mapping[str, str], prefix: str, *, mp4: bool) -> str | None:
    """Why a row's file is not the one that was published, or None when it is.

    Compares the exact size and the container signature; nothing is decoded.
    """
    recorded_path = (row.get(f"{prefix} Path") or "").strip()
    if not recorded_path:
        return "no file recorded"
    path = Path(recorded_path)
    try:
        expected_size = int(row.get(f"{prefix} Size (bytes)") or "")
    except ValueError:
        return "no size recorded"
    try:
        if not path.is_file():
            return "file missing"
        size = path.stat().st_size
        if size <= 8:
            return "file holds no audio"
        if size != expected_size:
            return f"{size} bytes, recorded as {expected_size}"
        with path.open("rb") as stream:
            header = stream.read(8)
    except OSError as exc:
        return f"cannot be read ({exc.strerror})"
    if mp4:
        return None if header[4:] == b"ftyp" else "not an MP4 file"
    return None if header[:4] == b"\x1aE\xdf\xa3" else "not a WebM file"


def aac_copy_problem(row: Mapping[str, str]) -> str | None:
    """Why an Opus row has no usable AAC copy, or None when it has one."""
    return _output_problem(row, "Compressed AAC", mp4=True)


def aac_copy_present(row: Mapping[str, str]) -> bool:
    """Check the optional copy for explicit AAC backfill."""
    return aac_copy_problem(row) is None


def archive_output_problem(row: Mapping[str, str]) -> str | None:
    """Why a row's primary playback file needs to be made again, or None."""
    return _output_problem(row, "Compressed", mp4=row.get("Format") == "m4a")


def archive_outputs_present(row: Mapping[str, str]) -> bool:
    """Only the primary playback file controls ordinary resume."""
    return archive_output_problem(row) is None
