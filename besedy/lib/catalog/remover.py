"""Hash-scoped removal of one recording and every artifact derived from it.

`catalog clean` reacts to source files that went missing; this module is the
inverse: given a recording that is still fully present, take it out of the
catalog CSVs and delete its staged/archived audio, transcripts, diarization and
speaker embeddings. RAG chunks and speaker clusters are not touched here - the
incremental ColBERT sync prunes hashes whose transcripts disappeared and
`cluster-speakers` rebuilds from the remaining embeddings, so a `run-pipeline`
after this removal brings those derived stores back in line.
"""

from __future__ import annotations

import re
import shutil
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from besedy.core.paths import catalog_transcripts_dirname, extract_timestamp_from_catalog
from besedy.lib.catalog.cleaner import (
    _get_transcript_search_roots,
    find_diarization_dirs,
    find_transcript_dirs,
)
from besedy.lib.catalog.manager import (
    build_record_for_file,
    load_csv,
    resolve_hash_column,
    write_merged_csv,
)
from besedy.lib.correction_guard import (
    ProtectedStagedAudio,
    is_protected,
    load_protected_staged_audio,
)
from besedy.lib.data.atomic_io import rewrite_lock

SPEAKER_EMBEDDINGS_DIRNAME = "speaker_embeddings"
AUDIO_HASH_SIDECAR_SUFFIX = ".audiohash"
# Derived catalog generations that carry one row per hash, in the order the
# pipeline produces them. Missing files are simply skipped.
CATALOG_CSV_SUFFIXES: tuple[str, ...] = (
    "",
    "_loudness",
    "_loudness_normalized",
    "_loudness_archived",
    "_duplicates",
    "_joined",
)
# The joined manifest has one row per source part of a join. The recording the
# catalog lists is the joined output, so a removed hash matches `Output Hash`.
# The parts left the catalog when they were joined; a part's hash going away
# (for example `clean` dropping a moved original) keeps the join's provenance.
JOINED_HASH_COLUMN = "Output Hash"
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_BASE_CATALOG_RE = re.compile(r"^audio_catalog_\d{8}_\d{6}\.csv$")


class InvalidAudioHashError(ValueError):
    """Raised when the hash is not a full lowercase SHA-256 hex digest."""


class CatalogTimestampError(ValueError):
    """Raised when a catalog path is not named audio_catalog_<YYYYMMDD_HHMMSS>.csv."""


@dataclass(frozen=True)
class CatalogGeneration:
    """The files one catalog's pipeline runs derive from its timestamp.

    Commands that change a catalog's artifacts use these paths, never the
    "latest" symlinks (`audio_catalog*.csv`, `audio_staged`,
    `transcripts/transcripts`), which may name another catalog.
    """

    catalog_csv: Path
    timestamp: str
    transcripts_parent: Path

    @property
    def transcripts_root(self) -> Path:
        return self.transcripts_parent / catalog_transcripts_dirname(self.timestamp)

    @property
    def embeddings_root(self) -> Path:
        return self.transcripts_parent / SPEAKER_EMBEDDINGS_DIRNAME

    @property
    def ingest_lock_path(self) -> Path:
        """The per-catalog lock admin uploads hold around their whole pipeline."""
        return self.catalog_csv.parent / f".ingest-{self.timestamp}.lock"

    @property
    def csv_paths(self) -> list[Path]:
        return derived_csv_paths(self.catalog_csv)

    def derived_csv(self, suffix: str) -> Path:
        return self.catalog_csv.with_name(f"{self.catalog_csv.stem}{suffix}.csv")


def catalog_generation(catalog_csv: Path, *, transcripts_parent: Path) -> CatalogGeneration:
    resolved = catalog_csv.resolve()
    timestamp = extract_timestamp_from_catalog(resolved)
    if timestamp is None:
        raise CatalogTimestampError(f"Could not extract a catalog timestamp from {resolved}")
    return CatalogGeneration(
        catalog_csv=resolved, timestamp=timestamp, transcripts_parent=transcripts_parent
    )


def normalize_audio_hash(value: str) -> str:
    rendered = value.strip().lower()
    if not _SHA256_RE.fullmatch(rendered):
        raise InvalidAudioHashError("audio hash must be a 64-character hex SHA-256 digest")
    return rendered


@dataclass
class RemovalPlan:
    audio_hash: str
    catalog_csv: Path
    csv_paths: list[Path] = field(default_factory=list)
    csv_rows: dict[str, int] = field(default_factory=dict)
    source_files: list[Path] = field(default_factory=list)
    staged_files: list[Path] = field(default_factory=list)
    archived_files: list[Path] = field(default_factory=list)
    transcript_dirs: list[Path] = field(default_factory=list)
    diarization_dirs: list[Path] = field(default_factory=list)
    embedding_dirs: list[Path] = field(default_factory=list)
    shared_catalog_refs: list[Path] = field(default_factory=list)
    shared_source_files: list[Path] = field(default_factory=list)
    shared_derived_files: list[Path] = field(default_factory=list)

    @property
    def files(self) -> list[Path]:
        return [*self.source_files, *self.staged_files, *self.archived_files]

    @property
    def dirs(self) -> list[Path]:
        return [*self.transcript_dirs, *self.diarization_dirs, *self.embedding_dirs]

    @property
    def is_empty(self) -> bool:
        return not self.files and not self.dirs and not any(self.csv_rows.values())


@dataclass
class RemovalResult:
    files_removed: int = 0
    # Staged audio a live correction workspace depends on is kept (ADR 0012).
    files_kept_for_correction: list[Path] = field(default_factory=list)
    dirs_removed: int = 0
    csv_rows_removed: dict[str, int] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors


def derived_csv_paths(catalog_csv: Path) -> list[Path]:
    stem = catalog_csv.stem
    return [catalog_csv.with_name(f"{stem}{suffix}.csv") for suffix in CATALOG_CSV_SUFFIXES]


def find_other_catalog_references(catalog_csv: Path, audio_hash: str) -> list[Path]:
    """Return other base catalogs that still contain ``audio_hash``.

    Transcript generations are catalog-scoped, but the speaker embedding cache
    is shared by decoded-audio hash. Keep that cache while another catalog can
    still use the recording.
    """
    audio_hash = normalize_audio_hash(audio_hash)
    return find_other_catalog_references_for(catalog_csv, [audio_hash])[audio_hash]


def find_other_catalog_references_for(
    catalog_csv: Path, hashes: Iterable[str]
) -> dict[str, list[Path]]:
    """`find_other_catalog_references` for many hashes, reading each catalog once."""
    wanted = {value.strip().lower() for value in hashes}
    references: dict[str, list[Path]] = {value: [] for value in wanted}
    current = catalog_csv.resolve()
    for candidate in sorted(catalog_csv.parent.glob("audio_catalog_*.csv")):
        if candidate.is_symlink() or not _BASE_CATALOG_RE.fullmatch(candidate.name):
            continue
        if candidate.resolve() == current:
            continue
        for value in wanted & _csv_hashes(candidate):
            references[value].append(candidate)
    return references


def _hash_column(csv_path: Path, columns: Sequence[str]) -> str | None:
    """The column a removed hash is matched against, or None when the CSV has none."""
    if csv_path.resolve().name.endswith("_joined.csv"):
        return JOINED_HASH_COLUMN if JOINED_HASH_COLUMN in columns else None
    try:
        return resolve_hash_column(columns, csv_path)
    except ValueError:
        return None


def _row_hash(row: dict[str, str], column: str) -> str:
    return (row.get(column, "") or "").strip().lower()


def _csv_hashes(csv_path: Path) -> set[str]:
    columns, rows = load_csv(csv_path, encoding="utf-8")
    hash_column = _hash_column(csv_path, columns)
    if hash_column is None:
        return set()
    return {_row_hash(row, hash_column) for row in rows}


def _rows_for_hash(csv_path: Path, audio_hash: str) -> list[dict[str, str]]:
    columns, rows = load_csv(csv_path, encoding="utf-8")
    hash_column = _hash_column(csv_path, columns)
    if hash_column is None:
        return []
    return [row for row in rows if _row_hash(row, hash_column) == audio_hash]


def _existing_paths(rows: Iterable[dict[str, str]], column: str) -> list[Path]:
    paths: list[Path] = []
    for row in rows:
        raw = (row.get(column, "") or "").strip()
        if not raw:
            continue
        candidate = Path(raw).expanduser()
        if candidate.is_file() and candidate not in paths:
            paths.append(candidate)
    return paths


def _archived_paths(rows: Sequence[dict[str, str]]) -> list[Path]:
    paths = _existing_paths(rows, "Compressed Path")
    # The AAC-in-MP4 copy that `catalog archive` writes next to the WebM,
    # whether or not the manifest recorded it (an interrupted backfill).
    paths.extend(path for path in _existing_paths(rows, "Compressed AAC Path") if path not in paths)
    for webm in _existing_paths(rows, "Compressed Path"):
        sibling = webm.with_suffix(".m4a")
        if webm.suffix == ".webm" and sibling.is_file() and sibling not in paths:
            paths.append(sibling)
    return paths


def _shared_source_paths(catalogs: Sequence[Path], audio_hash: str) -> set[Path]:
    return {
        source.resolve()
        for catalog in catalogs
        for source in _existing_paths(_rows_for_hash(catalog, audio_hash), "Full Path")
    }


def _other_source_paths(catalog_csv: Path, audio_hash: str) -> set[Path]:
    """The source files of the catalog's other recordings.

    When a file name is used again, the old recording's row can still name the file.
    """
    columns, rows = load_csv(catalog_csv, encoding="utf-8")
    hash_column = _hash_column(catalog_csv, columns)
    others = [row for row in rows if hash_column and _row_hash(row, hash_column) != audio_hash]
    return {source.resolve() for source in _existing_paths(others, "Full Path")}


def shared_derived_paths(catalogs: Sequence[Path], audio_hash: str) -> set[Path]:
    """Staged and archived files of ``audio_hash`` that other catalogs' manifests list.

    Explicit shared output directories can make catalogs reference the same
    staged or archived file. Keep that file while another catalog uses it.
    """
    key = audio_hash.strip().lower()
    return shared_derived_paths_for({key: list(catalogs)})[key]


def shared_derived_paths_for(references: dict[str, list[Path]]) -> dict[str, set[Path]]:
    """`shared_derived_paths` for many hashes, each mapped to the catalogs referencing it.

    Every manifest is parsed once, whatever the number of hashes.
    """
    wanted_by_catalog: dict[Path, set[str]] = {}
    for audio_hash, catalogs in references.items():
        for catalog in catalogs:
            wanted_by_catalog.setdefault(catalog, set()).add(audio_hash.strip().lower())

    paths_by_catalog: dict[Path, dict[str, set[Path]]] = {}
    for catalog, wanted in wanted_by_catalog.items():
        found: dict[str, set[Path]] = {}
        manifests = (
            (catalog.with_name(f"{catalog.stem}_loudness_normalized.csv"), _staged_paths),
            (catalog.with_name(f"{catalog.stem}_loudness_archived.csv"), _archived_paths),
        )
        for manifest, paths_of in manifests:
            if not manifest.is_file():
                continue
            for audio_hash, rows in _rows_by_hash(manifest, wanted).items():
                found.setdefault(audio_hash, set()).update(path.resolve() for path in paths_of(rows))
        paths_by_catalog[catalog] = found

    return {
        audio_hash.strip().lower(): {
            path
            for catalog in catalogs
            for path in paths_by_catalog[catalog].get(audio_hash.strip().lower(), set())
        }
        for audio_hash, catalogs in references.items()
    }


def _staged_paths(rows: Sequence[dict[str, str]]) -> list[Path]:
    return _existing_paths(rows, "Full Path")


def _rows_by_hash(csv_path: Path, wanted: set[str]) -> dict[str, list[dict[str, str]]]:
    """The rows of ``csv_path`` whose hash is in ``wanted``, grouped by hash."""
    columns, rows = load_csv(csv_path, encoding="utf-8")
    hash_column = _hash_column(csv_path, columns)
    grouped: dict[str, list[dict[str, str]]] = {}
    if hash_column is None:
        return grouped
    for row in rows:
        value = _row_hash(row, hash_column)
        if value in wanted:
            grouped.setdefault(value, []).append(row)
    return grouped


def find_existing_duplicates(
    generation: CatalogGeneration, hashes: Iterable[str]
) -> dict[str, Path]:
    """For each hash, a file the catalog's `_duplicates` CSV lists that still holds its audio.

    `catalog add` lists every copy there, and also a moved source while its old
    folder and Scan Root are missing or empty, until it is told of the move.
    Only a file whose audio is now another recording's is passed over; one that
    cannot be decoded counts, so that a failed check never leads to a deletion.
    """
    duplicates_csv = generation.derived_csv("_duplicates")
    if not duplicates_csv.is_file():
        return {}
    found: dict[str, Path] = {}
    wanted = {value.strip().lower() for value in hashes}
    for audio_hash, rows in _rows_by_hash(duplicates_csv, wanted).items():
        for path in _existing_paths(rows, "Duplicate Path"):
            record, _, _ = build_record_for_file(path)
            if record is None or record.hash == audio_hash:
                found[audio_hash] = path
                break
    return found


def find_offline_duplicates(
    generation: CatalogGeneration, hashes: Iterable[str]
) -> dict[str, Path]:
    """For each hash, a `_duplicates` path that may be on a drive that is not mounted.

    Its folder is missing too, so the file may only be out of reach.
    """
    duplicates_csv = generation.derived_csv("_duplicates")
    if not duplicates_csv.is_file():
        return {}
    found: dict[str, Path] = {}
    wanted = {value.strip().lower() for value in hashes}
    for audio_hash, rows in _rows_by_hash(duplicates_csv, wanted).items():
        for row in rows:
            raw = (row.get("Duplicate Path", "") or "").strip()
            if raw and not (path := Path(raw).expanduser()).parent.exists():
                found[audio_hash] = path
                break
    return found


def find_embedding_dirs(
    audio_hash: str, *, transcripts_root: Path, extra_roots: Sequence[Path] = ()
) -> list[Path]:
    """Locate `speaker_embeddings/<model>/file/<hash>/` under every known root."""
    roots: list[Path] = []
    for root in [*_get_transcript_search_roots(transcripts_root), *extra_roots]:
        cache_root = (
            root if root.name == SPEAKER_EMBEDDINGS_DIRNAME else root / SPEAKER_EMBEDDINGS_DIRNAME
        )
        if cache_root.is_dir() and cache_root not in roots:
            roots.append(cache_root)
    found: list[Path] = []
    for cache_root in roots:
        for model_dir in cache_root.iterdir():
            hash_dir = model_dir / "file" / audio_hash
            if hash_dir.is_dir() and hash_dir not in found:
                found.append(hash_dir)
    return found


def build_removal_plan(
    audio_hash: str,
    *,
    catalog_csv: Path,
    transcripts_root: Path,
    embedding_roots: Sequence[Path] = (),
    delete_source: bool = False,
    shared_catalog_refs: Sequence[Path] = (),
) -> RemovalPlan:
    audio_hash = normalize_audio_hash(audio_hash)
    plan = RemovalPlan(
        audio_hash=audio_hash,
        catalog_csv=catalog_csv,
        shared_catalog_refs=list(shared_catalog_refs),
    )
    shared_sources = _shared_source_paths(plan.shared_catalog_refs, audio_hash)
    shared_derived = shared_derived_paths(plan.shared_catalog_refs, audio_hash)

    def add_derived(target: list[Path], paths: Iterable[Path]) -> None:
        for path in paths:
            if path.resolve() in shared_derived:
                plan.shared_derived_files.append(path)
            else:
                target.append(path)

    for csv_path in derived_csv_paths(catalog_csv):
        if not csv_path.is_file():
            continue
        rows = _rows_for_hash(csv_path, audio_hash)
        plan.csv_paths.append(csv_path)
        plan.csv_rows[csv_path.name] = len(rows)
        if not rows:
            continue
        if csv_path == catalog_csv and delete_source:
            shared_sources |= _other_source_paths(csv_path, audio_hash)
            for source in _existing_paths(rows, "Full Path"):
                if source.resolve() in shared_sources:
                    plan.shared_source_files.append(source)
                    continue
                plan.source_files.append(source)
                sidecar = Path(f"{source}{AUDIO_HASH_SIDECAR_SUFFIX}")
                if sidecar.is_file():
                    plan.source_files.append(sidecar)
        elif csv_path.name.endswith("_loudness_normalized.csv"):
            add_derived(plan.staged_files, _existing_paths(rows, "Full Path"))
        elif csv_path.name.endswith("_loudness_archived.csv"):
            add_derived(plan.archived_files, _archived_paths(rows))

    plan.transcript_dirs = find_transcript_dirs(transcripts_root, audio_hash)
    plan.diarization_dirs = find_diarization_dirs(transcripts_root, audio_hash)
    if not plan.shared_catalog_refs:
        plan.embedding_dirs = find_embedding_dirs(
            audio_hash, transcripts_root=transcripts_root, extra_roots=embedding_roots
        )
    return plan


def remove_hash_from_csv(csv_path: Path, audio_hash: str) -> int:
    """Rewrite one catalog CSV without the hash's rows; atomic on success."""
    return remove_hashes_from_csv(csv_path, {audio_hash})


def remove_hashes_from_csv(csv_path: Path, hashes: Collection[str]) -> int:
    """Rewrite one catalog CSV without the rows of ``hashes``; atomic on success.

    The file is read again here, so rows appended since the caller planned the
    removal are kept. The read and the replace happen under the file's
    `rewrite_lock`, which `catalog add` appends and `catalog archive` writes
    under too, so no row they write in between lands in the replaced file.
    """
    wanted = {value.strip().lower() for value in hashes}
    with rewrite_lock(csv_path):
        return _remove_hashes_from_csv(csv_path, wanted)


def _remove_hashes_from_csv(csv_path: Path, hashes: set[str]) -> int:
    columns, rows = load_csv(csv_path, encoding="utf-8")
    hash_column = _hash_column(csv_path, columns)
    if hash_column is None:
        return 0
    kept = [row for row in rows if _row_hash(row, hash_column) not in hashes]
    removed_count = len(rows) - len(kept)
    if removed_count == 0:
        return 0
    write_merged_csv(csv_path, kept, columns=columns, encoding="utf-8")
    return removed_count


def execute_removal(
    plan: RemovalPlan,
    protected: Mapping[Path, ProtectedStagedAudio] | None = None,
) -> RemovalResult:
    """Delete artifacts first, then drop the CSV rows only when every deletion succeeded.

    Keeping the rows on a partial failure leaves the recording visible to
    `catalog check`/`clean` instead of silently orphaning the surviving files.
    Staged audio a live correction workspace depends on is kept: it is the
    audio that workspace's corrections refer to.
    """
    result = RemovalResult()
    if protected is None:
        protected = load_protected_staged_audio()

    for path in plan.files:
        if is_protected(path, protected):
            result.files_kept_for_correction.append(path)
            continue
        try:
            path.unlink(missing_ok=True)
            result.files_removed += 1
        except OSError as exc:
            result.errors.append(f"Failed to remove file {path}: {exc}")

    for directory in plan.dirs:
        try:
            shutil.rmtree(directory)
            result.dirs_removed += 1
        except FileNotFoundError:
            result.dirs_removed += 1
        except OSError as exc:
            result.errors.append(f"Failed to remove directory {directory}: {exc}")

    if result.errors:
        return result

    for csv_path in plan.csv_paths:
        try:
            result.csv_rows_removed[csv_path.name] = remove_hash_from_csv(csv_path, plan.audio_hash)
        except OSError as exc:
            result.errors.append(f"Failed to rewrite {csv_path}: {exc}")

    return result
