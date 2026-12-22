"""Find duplicate audio/video files by content hash."""

from __future__ import annotations

import argparse
import csv
from collections import defaultdict
from datetime import datetime
from pathlib import Path

from rich.console import Console

from besedy.commands.catalog.csv_utils import resolve_catalog_csv
from besedy.commands.catalog.default_paths import get_default_catalog_symlink
from besedy.core.cli_output import print_json_result
from besedy.core.paths import derive_common_root
from besedy.lib.audio.types import format_size
from besedy.lib.catalog.manager import read_fresh_audio_hash_sidecar


def load_catalog_hashes(catalog_path: Path) -> dict[str, str]:
    """Load the audio catalog and return a mapping of hash -> full path."""
    catalog_hashes = {}
    with open(catalog_path, "r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            hash_value = row.get("Hash", "").strip()
            full_path = row.get("Full Path", "").strip()
            if hash_value and full_path:
                catalog_hashes[hash_value] = full_path
    return catalog_hashes


def find_hash_sidecar_files(root_dir: Path) -> list[Path]:
    """Recursively find all .audiohash files, excluding metadata directories."""
    sidecar_files = []
    for path in root_dir.rglob("*.audiohash"):
        # Skip macOS metadata files
        if path.name.startswith("._"):
            continue
        # Skip Synology metadata directories
        if "@eaDir" in path.parts:
            continue
        sidecar_files.append(path)
    return sidecar_files


def parse_hash_sidecar_file(sidecar_path: Path) -> tuple[str, Path] | None:
    """Read only a fresh sidecar under the current decoded-audio identity contract."""
    media_path = sidecar_path.with_suffix("")
    try:
        hash_value = read_fresh_audio_hash_sidecar(
            sidecar_path, source_path=media_path, source_mtime=media_path.stat().st_mtime
        )
    except (OSError, UnicodeDecodeError):
        return None
    return (hash_value, media_path) if hash_value is not None else None


def get_file_size(path: Path) -> int:
    """Get file size in bytes, return 0 if file doesn't exist."""
    try:
        return path.stat().st_size
    except OSError:
        return 0


def register_parser(
    subparsers: argparse._SubParsersAction,  # type: ignore[type-arg]
    formatter_class: type[argparse.HelpFormatter],
) -> argparse.ArgumentParser:
    """Register the 'find-duplicates' subparser."""
    parser = subparsers.add_parser(
        "find-duplicates",
        help="Report files with identical audio content",
        description="""\
Reports files that share the same audio hash: the same decoded 16 kHz mono
audio, not necessarily the same file. Format, quality and size can differ, so
compare the files before removing any of them. Nothing is deleted.

Example:
  catalog find-duplicates                  # Scan the common parent of all catalog files
  catalog find-duplicates /data/recordings # Scan one directory
""",
        formatter_class=formatter_class,
    )
    parser.add_argument(
        "directory",
        type=Path,
        nargs="?",
        default=None,
        help="Directory to scan. Default: the common parent directory of all catalog files.",
    )
    parser.add_argument(
        "--catalog",
        type=Path,
        default=None,
        help="Path to the audio catalog CSV file. Default: audio_catalog.csv symlink.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="Output CSV file path. Default: duplicates_<timestamp>.csv.",
    )
    parser.add_argument(
        "--format",
        choices=["text", "json"],
        default="text",
        help="Output format: text for human reading, json for scripting.",
    )
    parser.set_defaults(func=handle_find_duplicates)
    return parser


def handle_find_duplicates(args: argparse.Namespace) -> int:
    """Find duplicate files by comparing content hashes."""
    console = Console()
    output_format = getattr(args, "format", "text")
    command_name = "find-duplicates"

    # Resolve catalog path first (needed to derive directory if not provided)
    try:
        catalog_path = resolve_catalog_csv(
            args.catalog,
            purpose="find-duplicates",
            default_symlink=get_default_catalog_symlink(),
        )
    except FileNotFoundError as e:
        if output_format == "json":
            print_json_result(
                name=command_name,
                status="error",
                result={"error": "catalog_not_found", "message": str(e)},
            )
        else:
            console.print(f"[red]Error:[/red] {e}")
        return 1

    # Load catalog
    if output_format == "text":
        console.print(f"Loading catalog from: {catalog_path}")
    catalog = load_catalog_hashes(catalog_path)
    if output_format == "text":
        console.print(f"  Found {len(catalog)} entries in catalog")

    # Determine directory to scan
    if args.directory is not None:
        directory = Path(args.directory)
    else:
        # Derive from catalog paths
        catalog_paths = list(catalog.values())
        directory = derive_common_root(catalog_paths)
        if directory is None:
            if output_format == "json":
                print_json_result(
                    name=command_name,
                    status="error",
                    result={
                        "error": "no_common_root",
                        "message": "Cannot derive common root from catalog paths. Please provide directory argument.",
                    },
                )
            else:
                console.print("[red]Error:[/red] Cannot derive common root from catalog paths.")
                console.print("Please provide the directory argument explicitly.")
            return 1
        if output_format == "text":
            console.print(f"  Derived scan directory: {directory}")

    # Validate directory
    if not directory.is_dir():
        if output_format == "json":
            print_json_result(
                name=command_name,
                status="error",
                result={"error": "directory_not_found", "path": str(directory)},
            )
        else:
            console.print(f"[red]Error:[/red] Directory not found: {directory}")
        return 1

    # Find all hash sidecar files
    if output_format == "text":
        console.print(f"\nScanning for hash sidecar files in: {directory}")
    sha256_files = find_hash_sidecar_files(directory)
    if output_format == "text":
        console.print(f"  Found {len(sha256_files)} sidecar files")

    # Parse hashes and build hash -> paths mapping
    if output_format == "text":
        console.print("\nParsing hashes...")
    hash_to_paths: dict[str, list[Path]] = defaultdict(list)
    errors = 0

    for sha256_file in sha256_files:
        result = parse_hash_sidecar_file(sha256_file)
        if result:
            file_hash, media_path = result
            # Catalog paths are stored resolved.
            media_path = media_path.resolve()
            if media_path not in hash_to_paths[file_hash]:
                hash_to_paths[file_hash].append(media_path)
        else:
            errors += 1

    if output_format == "text":
        console.print(f"  Parsed successfully: {len(sha256_files) - errors}")
        if errors:
            console.print(f"  Parse errors: {errors}")

    # Find duplicates (hashes with multiple paths), the catalogued file first
    duplicates = {
        h: sorted(paths, key=lambda p: (str(p) != catalog.get(h, ""), len(str(p))))
        for h, paths in hash_to_paths.items()
        if len(paths) > 1
    }
    unique_count = len(hash_to_paths)
    duplicate_groups = len(duplicates)
    duplicate_files = sum(len(paths) - 1 for paths in duplicates.values())

    # Calculate potential space savings
    total_savings = sum(get_file_size(p) for paths in duplicates.values() for p in paths[1:])

    if output_format == "text":
        console.print("\n[bold]=== Results ===[/bold]")
        console.print(f"Total unique hashes: {unique_count}")
        console.print(f"Duplicate groups: {duplicate_groups}")
        console.print(f"Total duplicate files: {duplicate_files}")
        console.print(f"Potential space savings: {format_size(total_savings)}")

    if not duplicates:
        if output_format == "text":
            console.print("\n[green]No duplicates found![/green]")
        elif output_format == "json":
            print_json_result(
                name=command_name,
                status="success",
                result={
                    "status": "success",
                    "duplicates_found": False,
                    "unique_hashes": unique_count,
                    "duplicate_groups": 0,
                    "duplicate_files": 0,
                    "potential_savings_bytes": 0,
                },
            )
        return 0

    # Write the CSV report
    if args.output:
        output_path = Path(args.output)
    else:
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        output_path = Path(f"duplicates_{timestamp}.csv")

    if output_format == "text":
        console.print(f"\nWriting report to: {output_path}")

    csv_rows = []
    with open(output_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(
            [
                "Hash",
                "GroupNum",
                "DuplicatePath",
                "DuplicateFilename",
                "FileSize",
                "SizeHuman",
                "InCatalog",
                "OriginalPath",
            ]
        )

        group_num = 0
        for file_hash, paths in sorted(duplicates.items()):
            group_num += 1
            original_path = paths[0]

            for path in paths[1:]:
                size = get_file_size(path)
                in_catalog = catalog.get(file_hash, "") == str(path)
                row = [
                    file_hash,
                    group_num,
                    str(path),
                    path.name,
                    size,
                    format_size(size),
                    "yes" if in_catalog else "no",
                    str(original_path),
                ]
                writer.writerow(row)
                csv_rows.append(
                    {
                        "hash": file_hash,
                        "group_num": group_num,
                        "duplicate_path": str(path),
                        "duplicate_filename": path.name,
                        "file_size": size,
                        "size_human": format_size(size),
                        "in_catalog": in_catalog,
                        "original_path": str(original_path),
                    }
                )

    if output_format == "text":
        console.print(f"\n[green]Done![/green] Report written to: {output_path}")
    elif output_format == "json":
        print_json_result(
            name=command_name,
            status="success",
            result={
                "status": "success",
                "mode": "report",
                "output_file": str(output_path),
                "unique_hashes": unique_count,
                "duplicate_groups": duplicate_groups,
                "duplicate_files": duplicate_files,
                "potential_savings_bytes": total_savings,
                "potential_savings_human": format_size(total_savings),
                "duplicates": csv_rows,
            },
        )

    return 0
