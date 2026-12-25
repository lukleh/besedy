"""Catalog add command - incrementally add new files to existing catalog."""

from __future__ import annotations

import argparse
import csv
import sys
from collections import Counter
from pathlib import Path

from besedy.commands.catalog.file_processing import (
    AddFilesResult,
    add_files_to_catalog,
    write_duplicates_report,
)
from besedy.commands.catalog.ui import DUPLICATES_CSV_COLUMNS
from besedy.core.paths import resolve_catalogs_root
from besedy.core.symlinks import (
    create_or_update_symlink,
    validate_symlink_can_be_created,
)
from besedy.lib.catalog.manager import (
    FileRecord,
    append_csv,
    build_record_for_file,
    check_ffmpeg,
    check_ffprobe,
    collect_input_files,
    file_record_to_row,
    get_iso8601_timestamp,
    get_supported_audio_extensions,
    load_csv,
    require_catalog_schema,
    require_csv_columns,
    resolve_hash_column,
    write_merged_csv,
)
from besedy.lib.data.atomic_io import atomic_path, rewrite_lock


def register_parser(
    subparsers: argparse._SubParsersAction,  # type: ignore[type-arg]
    formatter_class: type[argparse.HelpFormatter],
) -> argparse.ArgumentParser:
    """Register the 'add' subparser."""
    parser = subparsers.add_parser(
        "add",
        help="Incrementally add new audio files to an existing catalog",
        description="""\
Scans for new files and appends them to the catalog without re-processing
existing entries. Skips files whose hash already exists in the catalog.
When the cataloged file is gone and one of the scanned files has the same audio,
the file was moved and its new path is written to the catalog. If the old folder
and its Scan Root are missing or empty, the drive may only be unmounted, so such
paths are updated only with --moved.

Example:
  catalog add /mnt/new_recordings --csv audio_catalog.csv
  catalog add  # Re-scans Scan Root directories from existing catalog
  catalog add /mnt/new_disk/recordings --moved  # The whole folder moved there
""",
        formatter_class=formatter_class,
    )
    parser.add_argument(
        "paths",
        nargs="*",
        type=Path,
        help="Files/directories to scan. If omitted, uses unique 'Scan Root' values from the existing catalog.",
    )
    parser.add_argument(
        "--csv",
        type=Path,
        default=None,
        help="Catalog CSV to update. Default: audio_catalog.csv symlink.",
    )
    parser.add_argument(
        "--encoding",
        default="utf-8",
        help="Character encoding for the catalog CSV. Default: utf-8.",
    )
    parser.add_argument(
        "--skip-enrich",
        action="store_true",
        help="Skip metadata extraction (duration, codec, etc.). Creates minimal entries with just hash and path.",
    )
    parser.add_argument(
        "--ffprobe-binary",
        default="ffprobe",
        help="Path to ffprobe executable for metadata extraction.",
    )
    parser.add_argument(
        "--ffprobe-timeout",
        type=int,
        default=10,
        help="Seconds to wait for metadata extraction per file. Default: 10.",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Show each file as it's processed, including why files were skipped (already in catalog, not audio, etc.).",
    )
    parser.add_argument(
        "--no-audio-filter",
        action="store_true",
        help="Process ALL files, not just audio extensions. Useful for video files with audio tracks.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Show what would be added without updating the catalog or duplicates CSV.",
    )
    parser.add_argument(
        "--moved",
        action="store_true",
        help="Also update paths whose old folder and Scan Root are missing or empty. Use when the files were moved, not just unmounted.",
    )
    parser.add_argument(
        "--no-symlink",
        action="store_true",
        help="Do not create or update any symlinks (duplicates report).",
    )
    parser.set_defaults(func=handle_add)
    return parser


# What changes in a catalog row when its source file moves. The metadata tags and
# `added_at` stay as they are.
_SOURCE_FILE_COLUMNS = ("Filename", "Size (bytes)", "Size (human)", "Full Path", "Scan Root")


def _source_is_gone(path: Path, audio_hash: str, *, shared: bool) -> bool:
    """Whether a recording's cataloged file is missing or holds another recording now.

    A file is only read when the catalog names it more than once, since at most one of
    the entries is right.
    """
    if not path.exists():
        return True
    record = build_record_for_file(path)[0] if shared else None
    return record is not None and record.hash != audio_hash


def _find_moved_sources(
    candidates: list[FileRecord], listed_duplicates: dict[str, str]
) -> dict[str, FileRecord]:
    """The file that replaces each missing source, by hash.

    With several copies, the file that moved is the one that was not listed as a
    duplicate before, or else (this is a second run, with --moved) the one listed
    last. ``listed_duplicates`` maps each listed path to its ``added_at``.
    """
    moved: dict[str, FileRecord] = {}
    by_path = sorted(candidates, key=lambda r: str(r.full_path))
    for record in sorted(
        by_path, key=lambda r: listed_duplicates.get(str(r.full_path), "~"), reverse=True
    ):
        moved.setdefault(record.hash, record)
    return moved


def _source_folders(row: dict[str, str]) -> list[Path]:
    """The folder a source was in and its Scan Root, which may be the file itself."""
    scan_root = (row.get("Scan Root") or "").strip()
    folder = Path(row["Full Path"].strip()).parent
    return [folder, Path(scan_root)] if scan_root else [folder]


def _has_files(folder: Path) -> bool:
    """False for a missing or empty folder, which may be where a drive is mounted."""
    try:
        return any(folder.iterdir())
    except OSError:
        return False


def _folders_no_longer_scanned(
    rows: list[dict[str, str]], moved: dict[str, FileRecord], new_records: list[FileRecord]
) -> list[str]:
    """The Scan Roots that lost their last recording: `add` without a folder skips them."""
    left: set[str] = set()
    scanned = {record.scan_root for record in [*moved.values(), *new_records]}
    for row in rows:
        scan_root = (row.get("Scan Root") or "").strip()
        (left if (row.get("Hash") or "").strip() in moved else scanned).add(scan_root)
    return sorted(
        folder
        for folder in left
        if folder
        and Path(folder).is_dir()
        and not any(Path(folder).is_relative_to(root) for root in scanned if root)
    )


def _update_source_paths(csv_path: Path, moved: dict[str, FileRecord], *, encoding: str) -> None:
    with rewrite_lock(csv_path):
        columns, rows = load_csv(csv_path, encoding=encoding)
        for row in rows:
            record = moved.get((row.get("Hash") or "").strip())
            if record is not None:
                row.update(file_record_to_row(record, _SOURCE_FILE_COLUMNS))
        write_merged_csv(csv_path, rows, columns=columns, encoding=encoding)


def _update_duplicates_of_sources(
    duplicates_csv: Path,
    moved: dict[str, FileRecord],
    new_records: list[FileRecord],
    *,
    encoding: str,
) -> None:
    """Stop listing files that are sources now, and name the moved ones as the originals."""
    sources = {str(record.full_path) for record in [*moved.values(), *new_records]}
    with rewrite_lock(duplicates_csv):
        columns, rows = load_csv(duplicates_csv, encoding=encoding)
        kept: list[dict[str, str]] = []
        for row in rows:
            if (row.get("Duplicate Path") or "").strip() in sources:
                continue
            record = moved.get((row.get("Hash") or "").strip())
            if record is not None:
                row["Original Path"] = str(record.full_path)
            kept.append(row)
        write_merged_csv(duplicates_csv, kept, columns=columns, encoding=encoding)


def handle_add(args: argparse.Namespace) -> int:
    """Append new file entries to an existing catalog CSV."""
    # Resolve catalog path
    if args.csv:
        catalog_path = args.csv.expanduser()
    else:
        symlink_path = resolve_catalogs_root() / "audio_catalog.csv"
        if symlink_path.exists() or symlink_path.is_symlink():
            catalog_path = symlink_path.resolve()
        else:
            print(
                f"Error: No CSV provided and default '{symlink_path}' not found.",
                file=sys.stderr,
            )
            return 1

    if not catalog_path.is_file():
        print(f"Error: catalog not found at {catalog_path}", file=sys.stderr)
        return 1

    # Load existing catalog
    try:
        columns, existing_rows = load_csv(catalog_path, encoding=args.encoding)
    except Exception as exc:
        print(f"Error reading {catalog_path}: {exc}", file=sys.stderr)
        return 1

    try:
        hash_column = resolve_hash_column(columns, catalog_path)
        require_catalog_schema(columns, existing_rows, path=catalog_path)
    except ValueError as exc:
        print(
            f"Error: {exc}. Recreate the catalog with 'catalog create' before catalog add.",
            file=sys.stderr,
        )
        return 1

    # Extract existing hashes and paths
    existing_hashes: set[str] = set()
    hash_to_original_path: dict[str, str] = {}
    source_rows: dict[str, dict[str, str]] = {}
    for row in existing_rows:
        value = (row.get(hash_column, "") or "").strip()
        if value:
            existing_hashes.add(value)
            full_path = (row.get("Full Path", "") or "").strip()
            if full_path and value not in hash_to_original_path:
                hash_to_original_path[value] = full_path
                source_rows[value] = row

    # Load existing duplicates CSV to skip already-known duplicates
    existing_duplicate_paths: set[str] = set()
    existing_duplicate_rows: list[dict[str, str]] = []
    duplicates_csv_path = catalog_path.with_name(catalog_path.stem + "_duplicates.csv")
    if duplicates_csv_path.is_file():
        try:
            dup_columns, dup_rows = load_csv(duplicates_csv_path, encoding=args.encoding)
            require_csv_columns(dup_columns, DUPLICATES_CSV_COLUMNS, path=duplicates_csv_path)
            existing_duplicate_rows = dup_rows
            for row in dup_rows:
                dup_path = (row.get("Duplicate Path", "") or "").strip()
                if dup_path:
                    existing_duplicate_paths.add(dup_path)
            if existing_duplicate_paths:
                print(f"Loaded {len(existing_duplicate_paths)} existing duplicates from CSV")
        except (OSError, ValueError, csv.Error) as exc:
            print(f"Error reading {duplicates_csv_path}: {exc}", file=sys.stderr)
            return 1

    # The path of a source may also be the source of another recording, or a listed copy.
    named = Counter([*hash_to_original_path.values(), *existing_duplicate_paths])
    missing_sources = {
        value: source_rows[value]
        for value, path in hash_to_original_path.items()
        if _source_is_gone(Path(path), value, shared=named[path] > 1)
    }

    # Auto-detect paths if not provided: use unique Scan Root values from catalog
    if not args.paths:
        scan_roots: set[str] = set()
        for row in existing_rows:
            scan_root = (row.get("Scan Root", "") or "").strip()
            if scan_root:
                scan_roots.add(scan_root)

        if not scan_roots:
            print(
                "Error: No 'Scan Root' values found in catalog. Provide paths explicitly.",
                file=sys.stderr,
            )
            return 1

        # Validate directories exist
        valid_roots: list[Path] = []
        for root in sorted(scan_roots):
            root_path = Path(root)
            if root_path.is_dir():
                valid_roots.append(root_path)
            else:
                print(f"Warning: Scan root not found, skipping: {root}")

        if not valid_roots:
            print("Error: None of the scan roots exist.", file=sys.stderr)
            return 1

        print(f"Using {len(valid_roots)} scan root(s) from catalog:")
        for root in valid_roots:
            print(f"  {root}")
        args.paths = valid_roots

    # Detect supported audio extensions
    supported_extensions: set[str] | None = None
    if not args.no_audio_filter:
        ffmpeg_binary = args.ffmpeg_binary if hasattr(args, "ffmpeg_binary") else "ffmpeg"
        if check_ffmpeg(ffmpeg_binary):
            try:
                supported_extensions = get_supported_audio_extensions(ffmpeg_binary)
                ext_list = ", ".join(sorted(supported_extensions))
                print(f"Audio extension filter enabled: {ext_list}")
            except RuntimeError:
                pass
        else:
            print("Warning: ffmpeg not found, audio filtering disabled")

    # Check ffprobe before processing
    if not args.skip_enrich and not check_ffprobe(args.ffprobe_binary):
        print(
            f"ffprobe not found at '{args.ffprobe_binary}'. "
            "Install ffmpeg or rerun with --skip-enrich.",
            file=sys.stderr,
        )
        return 1

    listed_duplicates = {
        (row.get("Duplicate Path") or "").strip(): (row.get("added_at") or "").strip()
        for row in existing_duplicate_rows
    }

    # Process each scan root separately to assign correct Scan Root values
    all_new_records: list = []
    all_duplicate_records: list = []
    all_errors: list[str] = []
    all_sidecar_warnings: list[str] = []
    total_files_processed = 0

    for scan_path in args.paths:
        # Collect files for this specific path
        path_files, path_warnings = collect_input_files(
            [scan_path], supported_extensions=supported_extensions
        )
        for warning in path_warnings:
            print(warning, file=sys.stderr)

        if not path_files:
            continue

        total_files_processed += len(path_files)

        result = add_files_to_catalog(
            input_files=path_files,
            existing_hashes=existing_hashes,
            hash_to_original_path=hash_to_original_path,
            existing_duplicate_paths=existing_duplicate_paths,
            missing_source_hashes=missing_sources.keys(),
            ffprobe_binary=args.ffprobe_binary,
            ffprobe_timeout=args.ffprobe_timeout,
            skip_enrich=args.skip_enrich,
            use_color=sys.stdout.isatty(),
            # Stored resolved, like Full Path, so later readers (archive placement,
            # re-scans) never depend on the working directory of this run.
            scan_root=str(Path(scan_path).expanduser().resolve()),
        )

        # Aggregate results
        all_new_records.extend(result.new_records)
        all_duplicate_records.extend(result.duplicate_records)
        all_errors.extend(result.errors)
        all_sidecar_warnings.extend(result.sidecar_warnings)

        # Update tracking sets to handle cross-root duplicates
        for record in result.new_records:
            existing_hashes.add(record.hash)
            hash_to_original_path[record.hash] = str(record.full_path)
        # Nested scan roots visit the same file more than once.
        existing_duplicate_paths.update(str(r.full_path) for r in result.duplicate_records)

    if total_files_processed == 0:
        print("No files discovered to add.")
        return 0

    # Files renumbered, or a name used again, since the last run: a path where this run
    # found another recording is no source either.
    found_at = {str(r.full_path): r.hash for r in [*all_new_records, *all_duplicate_records]}
    for row in existing_rows:
        value = (row.get(hash_column) or "").strip()
        if found_at.get((row.get("Full Path") or "").strip(), value) != value:
            missing_sources.setdefault(value, row)

    # Files found for a missing source: one becomes the source again, the others
    # stay duplicates.
    found_sources = _find_moved_sources(
        [record for record in all_duplicate_records if record.hash in missing_sources],
        listed_duplicates,
    )
    moved: dict[str, FileRecord] = {}
    not_updated: list[str] = []
    for hash_value, record in found_sources.items():
        row = missing_sources[hash_value]
        folders = _source_folders(row)
        if args.moved or any(_has_files(folder) for folder in folders):
            # Stay with the Scan Root, which may be wider than the path of this run.
            scan_root = (row.get("Scan Root") or "").strip()
            if scan_root and record.full_path.is_relative_to(scan_root):
                record.scan_root = scan_root
            moved[hash_value] = record
            hash_to_original_path[hash_value] = str(record.full_path)
        else:
            not_updated.append(str(folders[0]))
    known_paths = {*listed_duplicates, *(str(record.full_path) for record in moved.values())}
    unlisted_duplicates: dict[str, FileRecord] = {}
    for record in all_duplicate_records:
        if str(record.full_path) not in known_paths:
            unlisted_duplicates.setdefault(str(record.full_path), record)
    all_duplicate_records = list(unlisted_duplicates.values())

    # Create combined result for rest of function
    result = AddFilesResult(
        new_records=all_new_records,
        duplicate_records=all_duplicate_records,
        errors=all_errors,
        sidecar_warnings=all_sidecar_warnings,
    )

    # Set added_at timestamp for all new and duplicate records
    current_timestamp = get_iso8601_timestamp()
    for record in result.new_records:
        record.added_at = current_timestamp
    for record in result.duplicate_records:
        record.added_at = current_timestamp

    # Append new records to catalog
    if result.new_records and not args.dry_run:
        rows_to_append = [file_record_to_row(record, columns) for record in result.new_records]
        append_csv(catalog_path, rows_to_append, columns=columns, encoding=args.encoding)

    if moved and not args.dry_run:
        # `catalog archive` reads the source paths from the loudness catalog.
        for csv_path in (
            catalog_path,
            catalog_path.with_name(f"{catalog_path.stem}_loudness.csv"),
        ):
            if csv_path.is_file():
                _update_source_paths(csv_path, moved, encoding=args.encoding)

    new_paths_listed = any(str(r.full_path) in listed_duplicates for r in result.new_records)
    if (moved or new_paths_listed) and not args.dry_run and duplicates_csv_path.is_file():
        _update_duplicates_of_sources(
            duplicates_csv_path, moved, result.new_records, encoding=args.encoding
        )

    # Write duplicates CSV (merge existing + new)
    dup_count = 0
    new_dup_count = 0
    if (result.duplicate_records or existing_duplicate_rows) and not args.dry_run:
        duplicates_csv_path = catalog_path.with_name(catalog_path.stem + "_duplicates.csv")

        # Write new duplicates using write_duplicates_report, then merge with existing
        if result.duplicate_records:
            # Build the new file in a temp file and replace the old one only
            # once it holds every row, so the web sync never reads a
            # duplicates CSV that lost the existing rows. Hold its rewrite
            # lock and read the existing rows again: `catalog remove` and
            # `clean` may have rewritten the file since this run started.
            with (
                rewrite_lock(duplicates_csv_path),
                atomic_path(duplicates_csv_path) as temp_dup_path,
            ):
                existing_duplicate_rows = []
                if duplicates_csv_path.is_file():
                    existing_columns, existing_duplicate_rows = load_csv(
                        duplicates_csv_path, encoding=args.encoding
                    )
                    require_csv_columns(
                        existing_columns, DUPLICATES_CSV_COLUMNS, path=duplicates_csv_path
                    )
                new_dup_count = write_duplicates_report(
                    result.duplicate_records,
                    result.new_records,
                    hash_to_original_path,
                    temp_dup_path,
                )

                # If we had existing rows, we need to prepend them
                if existing_duplicate_rows and new_dup_count > 0:
                    # Read the newly written rows
                    _, new_rows = load_csv(temp_dup_path, encoding=args.encoding)
                    # Combine: existing + new
                    combined_rows = existing_duplicate_rows + new_rows
                    dup_columns = list(DUPLICATES_CSV_COLUMNS)
                    with temp_dup_path.open("w", newline="", encoding="utf-8") as f:
                        writer = csv.DictWriter(
                            f, fieldnames=dup_columns, quoting=csv.QUOTE_MINIMAL
                        )
                        writer.writeheader()
                        writer.writerows(combined_rows)
                    dup_count = len(combined_rows)
                else:
                    dup_count = new_dup_count
        elif existing_duplicate_rows:
            # No new duplicates, but we have existing - keep them as-is
            dup_count = len(existing_duplicate_rows)

        if new_dup_count:
            print(
                f"Duplicates CSV updated: {duplicates_csv_path} ({new_dup_count} new, {dup_count} total)"
            )
            # Create symlink for duplicates
            duplicates_symlink = catalog_path.parent / "audio_catalog_duplicates.csv"
            if not args.no_symlink and duplicates_symlink != duplicates_csv_path:
                try:
                    validate_symlink_can_be_created(duplicates_symlink, description="duplicates")
                    create_or_update_symlink(
                        duplicates_symlink, duplicates_csv_path, description="duplicates"
                    )
                except RuntimeError as e:
                    print(f"Warning: Could not create duplicates symlink: {e}")

    # Print summary
    print(f"Catalog: {catalog_path}")
    print(f"Existing rows: {len(existing_rows)}")
    print(f"New files processed: {total_files_processed}")
    if args.dry_run:
        print(f"Rows to append: {len(result.new_records)}")
    else:
        print(f"Rows appended: {len(result.new_records)}")

    if result.new_records:
        print("Added:")
        for record in result.new_records:
            print(f"  {record.hash[:16]}... -> {record.full_path}")

    if moved:
        print("Paths to update:" if args.dry_run else "Paths updated:")
        for hash_value, record in moved.items():
            old_path = missing_sources[hash_value]["Full Path"]
            print(f"  {hash_value[:16]}... {old_path} -> {record.full_path}")
        for folder in _folders_no_longer_scanned(existing_rows, moved, result.new_records):
            print(f"  `catalog add` without a folder no longer scans {folder}")
    if not_updated:
        print(
            f"Paths not updated: {len(not_updated)}. The files were found at another path, but "
            "their old folder is missing or empty, so its drive may only be unmounted. "
            "If the files were moved, run this again with --moved."
        )
        for folder in sorted(set(not_updated)):
            print(f"  {folder} ({not_updated.count(folder)})")
    # `check` reports a path that does not exist, but cannot see this.
    replaced = [
        (hash_value, row["Full Path"])
        for hash_value, row in missing_sources.items()
        if hash_value not in found_sources and Path(row["Full Path"]).exists()
    ]
    if replaced:
        print("File not found, and its path holds another recording now:")
        for hash_value, path in replaced:
            print(f"  {hash_value[:16]}... {path}")

    if result.duplicate_records:
        print(f"Duplicates: {len(result.duplicate_records)}")
        if args.verbose:
            for record in result.duplicate_records:
                print(f"  {record.hash[:16]}... -> {record.full_path}")

    if result.sidecar_warnings:
        print("Warnings:")
        for warning in result.sidecar_warnings:
            print(f"  {warning}")

    if args.dry_run:
        print("Dry run - no catalog updates written.")

    return 0
