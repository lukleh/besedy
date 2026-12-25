"""CSV helpers shared by catalog commands."""

from __future__ import annotations

import sys
from pathlib import Path

from besedy.lib.workflow.common import CsvAudioRow, iter_audio_csv_rows


def resolve_catalog_csv(
    csv_path: Path | None,
    *,
    purpose: str,
    default_symlink: Path | None = None,
) -> Path:
    """Return a catalog CSV path, falling back to the project symlink.

    A symlink, explicit or the default, resolves to the file it names: callers
    derive companion files (`<stem>_loudness.csv`, ...) and the timestamp from
    this path, and the "latest" symlink names would derive other symlinks.
    """

    if csv_path is not None:
        candidate = csv_path.expanduser()
        if candidate.is_symlink():
            candidate = candidate.resolve()
    else:
        symlink = default_symlink
        if symlink and (symlink.exists() or symlink.is_symlink()):
            candidate = symlink.resolve()
        else:
            raise FileNotFoundError(
                f"No --csv provided for '{purpose}' and default '{symlink}' was not found."
            )
    if not candidate.is_file():
        raise FileNotFoundError(f"Catalog not found at {candidate} for '{purpose}'.")
    return candidate


def load_audio_rows(
    csv_path: Path,
    *,
    require_duration: bool,
    limit: int | None,
    invalid_durations: list[str] | None = None,
) -> list[CsvAudioRow]:
    """Load audio rows from a catalog CSV.

    With ``invalid_durations``, rows without a usable duration are reported,
    added to that list and left out, so one of them cannot block the rest.
    """

    rows = list(
        iter_audio_csv_rows(
            csv_path,
            require_duration=require_duration,
            invalid_durations=invalid_durations,
        )
    )
    for problem in invalid_durations or []:
        print(f"Skipping {problem}", file=sys.stderr)
    if limit is not None:
        rows = rows[:limit]
    return rows
