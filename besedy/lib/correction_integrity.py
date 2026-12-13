"""Nightly integrity check of live correction workspaces (ADR 0012).

Correction work cannot be redone, so production checks every night that what
it depends on is still intact. ``web/scripts/correction-integrity-check.sh``
reads the workspaces from PostgreSQL and passes them here as JSON; this module
checks, for each live workspace:

- the frozen source file still has the fingerprint recorded at start;
- cutting that source again gives exactly the stored spans and their original
  text, with the stored segmentation version and parameters;
- the stored gaps (ADR 0018) are exactly the ones between those spans in the
  staged audio, whose length is read from its WAV header;
- the staged audio still has the recorded size, and its SHA-256 on the nights
  its turn comes (``--audio-hash-every-days``; hashing every WAV every night
  reads hundreds of megabytes per workspace);
- the workspace manifest the Python guards read is present and agrees;
- every text revision still matches its hash (counted in SQL).

A workspace cut by another segmentation version fails the check; it must be
migrated to the current contract before this code can verify its spans.

It also reports orphan manifests: an ``active`` or ``starting`` manifest whose
workspace is not live in the database, left by a start that crashed before its
commit. The Python guards keep such a manifest's audio, because without the
database they cannot tell it from a live one, so it has to be removed by hand
once checked. A ``starting`` manifest younger than an hour is left out, as it
may belong to a start still in progress.

Usage: ``python -m besedy.lib.correction_integrity [--corrections-root DIR]
[--audio-hash-every-days N | --skip-audio-hash] < workspaces.json``. Exits 1
when anything is wrong.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import wave
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from besedy.core.paths_runtime import resolve_corrections_root
from besedy.lib import correction_segmentation as cs
from besedy.lib.catalog.manager import source_file_sha256
from besedy.lib.correction_guard import (
    MANIFEST_NAME,
    PROTECTING_STATUSES,
    CorrectionManifestError,
    manifest_paths,
    map_recorded_path,
    read_manifest,
)

# A start younger than this may still be committing; its manifest is no orphan yet.
START_IN_PROGRESS = timedelta(hours=1)


@dataclass
class WorkspaceCheck:
    problems: list[str] = field(default_factory=list)


def audio_hash_due(workspace_id: str, every_days: int, today: date) -> bool:
    """Whether tonight is this workspace's turn to hash its staged audio.

    Each workspace gets a fixed night in every ``every_days``, so the whole
    set is hashed once per cycle and the nightly load stays even.
    """
    if every_days <= 1:
        return True
    turn = int(hashlib.sha256(workspace_id.encode("utf-8")).hexdigest(), 16) % every_days
    return today.toordinal() % every_days == turn


def check_workspace(
    workspace: Mapping[str, Any],
    corrections_root: Path,
    *,
    hash_audio: bool = True,
    path_map: Mapping[str, str] | None = None,
) -> WorkspaceCheck:
    """What one workspace check found; no problems when it is intact."""
    result = WorkspaceCheck()
    problems = result.problems
    workspace_dir = (
        corrections_root / f"corrections_{workspace['workflow_group_id']}" / str(workspace["id"])
    )

    source_path = workspace_dir / "source" / "transcript.json"
    try:
        source_bytes = source_path.read_bytes()
    except OSError as exc:
        problems.append(f"frozen source unreadable: {exc}")
        return result
    if hashlib.sha256(source_bytes).hexdigest() != workspace["source_fingerprint"]:
        problems.append("frozen source fingerprint changed")

    segmentation: cs.Segmentation | None = None
    if workspace["segmentation_version"] != cs.SEGMENTATION_VERSION:
        problems.append(
            f"unsupported segmentation {workspace['segmentation_version']}, this code cuts "
            f"{cs.SEGMENTATION_VERSION}; migrate the workspace before checking its spans"
        )
    else:
        try:
            segmentation = cs.segment_transcript(json.loads(source_bytes.decode("utf-8")))
        except (ValueError, cs.SegmentationError) as exc:
            problems.append(f"frozen source cannot be segmented: {exc}")
        else:
            if dict(workspace.get("segmentation_params") or {}) != segmentation.params:
                problems.append("segmentation parameters differ from the recorded ones")
            if segmentation.chunk_count != workspace["source_chunk_count"]:
                problems.append("chunk count differs from the recorded one")
            expected = [
                [s.chunk, s.first_region, s.last_region, s.start_sample, s.end_sample]
                for s in segmentation.spans
            ]
            rows = [list(span) for span in workspace.get("spans") or []]
            stored = [row[:5] for row in rows]
            if stored != expected:
                problems.append(
                    f"stored spans differ from the segmentation of the frozen source "
                    f"({len(stored)} stored, {len(expected)} expected)"
                )
            else:
                # The cut can agree while the text does not: for a source without
                # decoded chunks the words are placed by a rule of their own.
                differing = sum(
                    1
                    for row, span in zip(rows, segmentation.spans)
                    if len(row) < 6
                    or row[5] != hashlib.sha256(span.text.encode("utf-8")).hexdigest()
                )
                if differing:
                    problems.append(
                        f"the original text of {differing} span(s) differs from the "
                        f"segmentation of the frozen source"
                    )

    audio_path = map_recorded_path(str(workspace["staged_audio_path"]), path_map or {})
    try:
        size = audio_path.stat().st_size
    except OSError as exc:
        problems.append(f"staged audio unreadable: {exc}")
    else:
        if size != int(workspace["staged_audio_size"]):
            problems.append("staged audio size changed")
        elif hash_audio and source_file_sha256(audio_path) != workspace["staged_audio_sha256"]:
            problems.append("staged audio content changed")
        elif segmentation is not None:
            # Only against audio that is still the recorded one: its length
            # decides where the gap after the last span ends.
            try:
                with wave.open(str(audio_path), "rb") as audio:
                    total_samples = audio.getnframes()
            except (OSError, EOFError, wave.Error) as exc:
                problems.append(f"staged audio length unreadable, gaps not checked: {exc}")
            else:
                expected_gaps = [
                    list(gap) for gap in cs.gap_bounds(segmentation.spans, total_samples)
                ]
                stored_gaps = [list(gap) for gap in workspace.get("gaps") or []]
                if stored_gaps != expected_gaps:
                    problems.append(
                        f"stored gaps differ from the ones between the spans "
                        f"({len(stored_gaps)} stored, {len(expected_gaps)} expected)"
                    )

    try:
        manifest, protected = read_manifest(workspace_dir / MANIFEST_NAME)
    except CorrectionManifestError as exc:
        problems.append(f"workspace manifest unreadable: {exc}")
    else:
        if manifest["status"] != "active":
            problems.append("workspace manifest does not say active")
        for label, recorded, expected_value in (
            ("workspace", protected.workspace_id, str(workspace["id"])),
            ("catalog", protected.catalog_id, str(workspace["workflow_group_id"])),
            ("audio hash", protected.audio_hash, workspace["audio_hash"]),
            (
                "segmentation version",
                manifest.get("segmentation_version"),
                workspace["segmentation_version"],
            ),
        ):
            if recorded != expected_value:
                problems.append(f"workspace manifest {label} differs from the database")

        staged = manifest["staged_audio"]
        if staged.get("sha256") != workspace["staged_audio_sha256"]:
            problems.append("workspace manifest names other staged audio")
        if type(staged.get("size")) is not int or staged["size"] != int(
            workspace["staged_audio_size"]
        ):
            problems.append("workspace manifest staged audio size differs from the database")
        try:
            manifest_audio = map_recorded_path(str(protected.path), path_map or {})
            if manifest_audio.expanduser().resolve() != audio_path.expanduser().resolve():
                problems.append("workspace manifest staged audio path differs from the database")
        except (OSError, ValueError) as exc:
            problems.append(f"workspace manifest staged audio path is invalid: {exc}")

    # Segments and gaps are compared apart above, so their order among each
    # other is checked here: publication and the check itself go by ordinal.
    if int(workspace.get("misplaced_pieces") or 0):
        problems.append(
            f"{workspace['misplaced_pieces']} pieces are not numbered in the order of the recording"
        )
    if int(workspace.get("bad_revision_hashes") or 0):
        problems.append(f"{workspace['bad_revision_hashes']} revisions no longer match their hash")
    return result


def check_workspaces(
    workspaces: Iterable[Mapping[str, Any]],
    corrections_root: Path,
    *,
    audio_hash_every_days: int | None = 1,
    path_map: Mapping[str, str] | None = None,
    today: date | None = None,
) -> dict[str, WorkspaceCheck]:
    """Check every workspace; ``audio_hash_every_days=None`` never hashes audio."""
    today = today or date.today()
    return {
        str(workspace["id"]): check_workspace(
            workspace,
            corrections_root,
            hash_audio=audio_hash_every_days is not None
            and audio_hash_due(str(workspace["id"]), audio_hash_every_days, today),
            path_map=path_map,
        )
        for workspace in workspaces
    }


def _updated_at(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def find_orphan_manifests(
    corrections_root: Path, live_workspace_ids: Iterable[str], *, now: datetime | None = None
) -> dict[str, list[str]]:
    """Protecting manifests with no live workspace behind them, keyed by path."""
    live = set(live_workspace_ids)
    now = now or datetime.now(timezone.utc)
    orphans: dict[str, list[str]] = {}
    for path in manifest_paths(corrections_root):
        try:
            data, entry = read_manifest(path)
        except CorrectionManifestError as exc:
            orphans[str(path)] = [str(exc)]
            continue
        if data["status"] not in PROTECTING_STATUSES or entry.workspace_id in live:
            continue
        updated = _updated_at(data.get("updated_at"))
        if data["status"] == "starting" and updated and now - updated < START_IN_PROGRESS:
            continue
        orphans[str(path)] = [
            f"{data['status']} manifest with no live workspace in the database; it keeps "
            f"{entry.path} from clean and re-staging. Remove it once checked"
        ]
    return orphans


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--corrections-root", type=Path, default=None)
    hashing = parser.add_mutually_exclusive_group()
    hashing.add_argument(
        "--audio-hash-every-days",
        type=int,
        default=1,
        metavar="N",
        help="Hash each workspace's staged audio on one night in N (default: every night)",
    )
    hashing.add_argument(
        "--skip-audio-hash",
        action="store_true",
        help="Check staged audio size only, not its SHA-256",
    )
    parser.add_argument(
        "--map-path",
        action="append",
        default=[],
        metavar="FROM=TO",
        help="Read staged audio recorded under FROM from TO (for test environments)",
    )
    args = parser.parse_args(argv)
    path_map = dict(item.split("=", 1) for item in args.map_path)

    workspaces = json.load(sys.stdin) or []
    root = resolve_corrections_root(args.corrections_root)
    results = check_workspaces(
        workspaces,
        root,
        audio_hash_every_days=None if args.skip_audio_hash else args.audio_hash_every_days,
        path_map=path_map,
    )
    failed = {workspace: check for workspace, check in results.items() if check.problems}
    for workspace, check in results.items():
        print(f"{'FAIL' if check.problems else 'OK  '} {workspace}")
        for problem in check.problems:
            print(f"     - {problem}")
    orphans = find_orphan_manifests(root, (str(w["id"]) for w in workspaces))
    for path, problems in orphans.items():
        print(f"FAIL {path}")
        for problem in problems:
            print(f"     - {problem}")
    print(
        f"{len(results)} workspaces checked, {len(failed)} with problems, "
        f"{len(orphans)} orphan manifests"
    )
    return 1 if failed or orphans else 0


if __name__ == "__main__":
    raise SystemExit(main())
