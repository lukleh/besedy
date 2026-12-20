"""Cheap resume checks for previously validated playback artifacts."""

from collections.abc import Mapping
from pathlib import Path


def _matches_output(row: Mapping[str, str], prefix: str, *, mp4: bool) -> bool:
    """Check container signature and exact published size without decoding the catalog."""
    try:
        path = Path(row[f"{prefix} Path"])
        expected_size = int(row[f"{prefix} Size (bytes)"])
        if not path.is_file() or expected_size <= 8 or path.stat().st_size != expected_size:
            return False
        with path.open("rb") as stream:
            header = stream.read(8)
        return header[4:] == b"ftyp" if mp4 else header[:4] == b"\x1aE\xdf\xa3"
    except (KeyError, OSError, TypeError, ValueError):
        return False


def aac_copy_present(row: Mapping[str, str]) -> bool:
    """Apply the same copy checks on both normal resume and AAC-only backfill."""
    return _matches_output(row, "Compressed AAC", mp4=True)


def archive_outputs_present(row: Mapping[str, str], *, require_aac: bool = False) -> bool:
    """An M4A primary already supplies AAC. Opus can have a separate copy."""
    if (row.get("Format") or "").strip().lower() == "m4a":
        return _matches_output(row, "Compressed", mp4=True)
    return _matches_output(row, "Compressed", mp4=False) and (
        not require_aac or aac_copy_present(row)
    )
