"""Prefect flow that removes a web-ingested recording and everything derived from it.

Counterpart of :mod:`ingest_recording`: the same host worker runs the catalog
CLI so the recording leaves the catalog CSVs, its staged/archived audio,
transcripts, diarization and embeddings are deleted, and a follow-up
`run-pipeline` lets the incremental ColBERT sync prune the hash and
`cluster-speakers` rebuild without it. The web app finishes the job by removing
its own rows and re-syncing the projection.
"""

from __future__ import annotations

import shutil
from pathlib import Path

from prefect import flow, task

from besedy.lib.catalog.manager import load_csv, resolve_hash_column
from besedy.lib.catalog.remover import normalize_audio_hash
from besedy.lib.internal_ingest_client import IngestCompletionStatus, IngestProgressReport
from besedy.lib.workflow.common import EXIT_ROWS_SKIPPED

from ..json_types import JsonDict
from .ingest_recording import (
    MAX_ERROR_MESSAGE_LENGTH,
    IngestFlowError,
    IngestPaths,
    _report_failure_best_effort,
    catalog_ingest_lock,
    deliver_completion,
    progress_reporter,
    resolve_ingest_paths,
    run_catalog_cli,
)


def _check_removal_owner(paths: IngestPaths, audio_hash: str) -> None:
    """Check every matching primary row under the catalog ingest lock.

    A failed intake can have a hash before catalog add. A later successful
    upload of those bytes owns its own source and all shared hash artifacts.
    No primary row is valid on a retry after catalog removal already succeeded.
    """
    columns, rows = load_csv(paths.catalog_csv, encoding="utf-8")
    hash_column = resolve_hash_column(columns, paths.catalog_csv)
    accepted = paths.accepted_dir.resolve()
    for row in rows:
        if (row.get(hash_column) or "").strip().lower() != audio_hash:
            continue
        source = Path((row.get("Full Path") or "").strip()).expanduser()
        if (
            not source.is_absolute()
            or paths.accepted_dir.is_symlink()
            or source.is_symlink()
            or source.parent.resolve() != accepted
        ):
            raise IngestFlowError(
                "The catalog source does not belong to this intake. Nothing was removed.",
                error_code="removal_owner_mismatch",
            )


@task
def remove_recording_artifacts(catalog_csv: str, audio_hash: str, intake_id: str) -> None:
    progress_reporter(intake_id)(IngestProgressReport(label="catalog remove"))
    run_catalog_cli(
        [
            "remove",
            "--csv",
            catalog_csv,
            "--hash",
            audio_hash,
            "--execute",
            "--delete-source",
            "--format",
            "json",
        ],
        stage="catalog_remove",
    )


@task
def refresh_derived_stores(catalog_csv: str, intake_id: str) -> str | None:
    """Prune the RAG index and rebuild speaker clusters; best effort.

    The recording is already gone from the catalog at this point, so a failure
    here must not turn the removal into a failed job - it is reported as a
    warning and the operator can re-run `catalog run-pipeline` by hand.
    """
    try:
        run_catalog_cli(
            ["run-pipeline", "--csv", catalog_csv, "--no-symlink"],
            stage="run_pipeline",
            progress=progress_reporter(intake_id),
        )
    except IngestFlowError as exc:
        if exc.return_code == EXIT_ROWS_SKIPPED:
            # Other catalog rows were skipped; every step, including the
            # ColBERT prune and cluster-speakers, still ran.
            return None
        return str(exc)
    return None


@task
def remove_intake_dirs(paths: list[str]) -> None:
    for raw in paths:
        shutil.rmtree(Path(raw), ignore_errors=True)


def _intake_dirs(paths: IngestPaths) -> list[str]:
    return [str(paths.incoming_dir), str(paths.accepted_dir), str(paths.rejected_dir)]


@flow(name="remove_recording_flow", log_prints=True)
def remove_recording_flow(
    catalog_id: str,
    intake_id: str,
    audio_hash: str,
    removal_operation_id: str,
    requested_by_id: str | None = None,
) -> JsonDict:
    del requested_by_id
    audio_hash = normalize_audio_hash(audio_hash)
    paths = resolve_ingest_paths(catalog_id, intake_id)

    with catalog_ingest_lock(paths.lock_path):
        try:
            _check_removal_owner(paths, audio_hash)
            remove_recording_artifacts(str(paths.catalog_csv), audio_hash, paths.intake_id)
            warning = refresh_derived_stores(str(paths.catalog_csv), paths.intake_id)
            remove_intake_dirs(_intake_dirs(paths))
        except Exception as exc:
            _report_failure_best_effort(
                paths.intake_id,
                exc,
                audio_hash=audio_hash,
                removal_operation_id=removal_operation_id,
            )
            raise

    outcome: JsonDict = {
        "removalOperationId": removal_operation_id,
        "status": IngestCompletionStatus.REMOVED.value,
        "audioHash": audio_hash,
        "errorCode": "derived_refresh_failed" if warning else None,
        "errorMessage": warning[:MAX_ERROR_MESSAGE_LENGTH] if warning else None,
    }
    deliver_completion(paths.intake_id, outcome)
    return outcome
