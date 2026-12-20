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
    """Check the optional copy for explicit AAC backfill."""
    return _matches_output(row, "Compressed AAC", mp4=True)


def archive_outputs_present(row: Mapping[str, str]) -> bool:
    """Only the primary playback file controls ordinary resume."""
    if (row.get("Format") or "").strip().lower() == "m4a":
        return _matches_output(row, "Compressed", mp4=True)
    return _matches_output(row, "Compressed", mp4=False)
