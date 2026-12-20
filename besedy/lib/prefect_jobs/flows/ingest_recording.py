"""Prefect flow that ingests a web-uploaded recording into a catalog.

The flow runs on a host worker (it needs the operator's Docker/GPU access for
the pipeline). Every path is derived from the validated catalog and intake ids
using the worker's own configuration; display metadata never selects a path.
"""

from __future__ import annotations

import fcntl
import os
import queue
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import UUID

from prefect import flow, task
from prefect.client.orchestration import get_client
from prefect.client.schemas.actions import ArtifactCreate
from prefect.context import FlowRunContext
from prefect.states import State

from besedy.core.paths import (
    PROJECT_ROOT,
    resolve_catalogs_root,
    resolve_uploads_root,
    sanitize_component,
)
from besedy.lib.catalog.manager import (
    audio_content_sha256sum,
    collect_hashes,
    load_csv,
    resolve_hash_column,
    source_file_sha256,
    write_audio_hash_sidecar,
)
from besedy.lib.internal_ingest_client import (
    BesedyIngestClient,
    IngestClientError,
    IngestCompletionReport,
    IngestCompletionStatus,
    IngestProgressReport,
    build_besedy_ingest_client_from_env,
)
from besedy.lib.job_records import (
    JOB_RECORDS_ENV,
    JOB_RESULT_ARTIFACT_TYPE,
    job_record,
    parse_job_record,
)
from besedy.lib.workflow.common import EXIT_ROWS_SKIPPED
from besedy.lib.workflow.paths import missing_pipeline_transcripts

from ..json_types import JsonDict
from ..models import (
    validate_deployment_catalog_id,
    validate_intake_id,
    validate_original_filename,
)

INCOMING_DIRNAME = "incoming"
ACCEPTED_DIRNAME = "accepted"
REJECTED_DIRNAME = "rejected"
CLI_OUTPUT_TAIL_LINES = 40
MAX_ERROR_MESSAGE_LENGTH = 2000
_SAFE_EXTENSION_RE = re.compile(r"^\.[a-z0-9]{1,8}$")

ProgressReporter = Callable[[IngestProgressReport], None]

# The command itself is edited by admins in the web app and arrives in the
# completion response; this host switch decides whether the worker runs it.
POST_INGEST_ENABLED_ENV = "BESEDY_INGEST_POST_COMMAND_ENABLED"
POST_INGEST_TEMPLATE_ENV = "BESEDY_INGEST_POST_COMMAND_TEMPLATE"
POST_INGEST_TIMEOUT_ENV = "BESEDY_INGEST_POST_COMMAND_TIMEOUT"
DEFAULT_POST_INGEST_TIMEOUT_SECONDS = 3600
# How long output may still arrive after the command's process ended.
POST_INGEST_OUTPUT_GRACE_SECONDS = 5.0
POST_INGEST_PLACEHOLDERS = frozenset({"event_id", "audio_hash", "catalog_id", "intake_id"})
# Credentials the worker needs for its own callbacks and backends; the
# post-ingest command gets the rest of the worker environment.
POST_INGEST_WITHHELD_ENV = ("BESEDY_JOB_SERVICE_SECRET", "HF_TOKEN", "PREFECT_API_AUTH_STRING")
_PLACEHOLDER_RE = re.compile(r"\{([a-z_]+)\}")


class IngestFlowError(RuntimeError):
    """Raised for ingest failures that carry a stable error code for the web app."""

    def __init__(self, message: str, *, error_code: str, return_code: int | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code
        # Exit code of the catalog CLI command that failed, if one did.
        self.return_code = return_code


@dataclass(slots=True, frozen=True)
class IngestPaths:
    catalog_id: str
    intake_id: str
    incoming_dir: Path
    accepted_dir: Path
    rejected_dir: Path
    catalog_csv: Path
    lock_path: Path


def resolve_ingest_paths(
    catalog_id: str,
    intake_id: str,
    *,
    uploads_root: Path | None = None,
    catalogs_root: Path | None = None,
) -> IngestPaths:
    catalog_id = validate_deployment_catalog_id(catalog_id)
    intake_id = validate_intake_id(intake_id)
    uploads = (uploads_root or resolve_uploads_root()).expanduser()
    catalogs = (catalogs_root or resolve_catalogs_root()).expanduser()
    catalog_uploads = uploads / catalog_id
    return IngestPaths(
        catalog_id=catalog_id,
        intake_id=intake_id,
        incoming_dir=catalog_uploads / INCOMING_DIRNAME / intake_id,
        accepted_dir=catalog_uploads / ACCEPTED_DIRNAME / intake_id,
        rejected_dir=catalog_uploads / REJECTED_DIRNAME / intake_id,
        catalog_csv=catalogs / f"audio_catalog_{catalog_id}.csv",
        lock_path=catalogs / f".ingest-{catalog_id}.lock",
    )


def find_intake_source(incoming_dir: Path) -> Path:
    """Return the single uploaded file inside an intake directory."""
    if not incoming_dir.is_dir():
        raise IngestFlowError(
            f"Intake directory not found: {incoming_dir}", error_code="intake_missing"
        )
    candidates = [
        path
        for path in sorted(incoming_dir.iterdir())
        if path.is_file() and not path.name.startswith(".") and path.suffix != ".audiohash"
    ]
    if len(candidates) != 1:
        raise IngestFlowError(
            f"Intake directory must contain exactly one file, found {len(candidates)}: "
            f"{incoming_dir}",
            error_code="intake_invalid",
        )
    return candidates[0]


def catalog_hashes(catalog_csv: Path) -> set[str]:
    columns, rows = load_csv(catalog_csv, encoding="utf-8")
    hash_column = resolve_hash_column(columns, catalog_csv)
    return {value.lower() for value in collect_hashes(rows, hash_column=hash_column)}


def catalog_sources(catalog_csv: Path, audio_hash: str) -> list[Path]:
    """Read every primary row for one decoded recording under the ingest lock."""
    columns, rows = load_csv(catalog_csv, encoding="utf-8")
    hash_column = resolve_hash_column(columns, catalog_csv)
    return [
        Path((row.get("Full Path") or "").strip()).expanduser()
        for row in rows
        if (row.get(hash_column) or "").strip().lower() == audio_hash
    ]


def accepted_filename(original_filename: str, source: Path) -> str:
    """Display-derived name inside the per-intake accepted directory."""
    stem = sanitize_component(Path(original_filename).stem) or "recording"
    extension = source.suffix.lower()
    if not _SAFE_EXTENSION_RE.fullmatch(extension):
        extension = ""
    return f"{stem}{extension}"


def catalog_cli_command(args: Sequence[str]) -> list[str]:
    return [sys.executable, "-m", "besedy.cli.catalog", *args]


def progress_reporter(intake_id: str, *, log: Callable[[str], None] = print) -> ProgressReporter:
    """Send step reports to the web app; best effort, never raises.

    Progress is only a display: a report that cannot be delivered is logged and
    dropped, so it never fails or retries the run, and each request is capped at
    a few seconds. Without client configuration, reports are off after one warning.
    """
    client: BesedyIngestClient | None = None
    disabled = False

    def report(progress: IngestProgressReport) -> None:
        nonlocal client, disabled
        if disabled:
            return
        if client is None:
            try:
                client = build_besedy_ingest_client_from_env()
            except Exception as exc:
                disabled = True
                log(f"Progress reports for intake {intake_id} are off: {exc}")
                return
        try:
            client.report_progress(intake_id=intake_id, report=progress)
        except Exception as exc:
            log(f"Progress report '{progress.label}' for intake {intake_id} failed: {exc}")

    return report


def run_catalog_cli(
    args: Sequence[str],
    *,
    stage: str,
    cwd: Path = PROJECT_ROOT,
    log: Callable[[str], None] = print,
    expect_result: bool = False,
    progress: ProgressReporter | None = None,
) -> JsonDict | None:
    """Run a catalog CLI subcommand in its own process group and stream its output.

    A fresh interpreter mirrors what the operator runs by hand and keeps the CLI's
    ``sys.exit``/signal handling out of the Prefect flow process. The process group
    lets a cancelled flow terminate the whole tree, including Docker backend runs.

    Only versioned JSON-line records carry progress/results. Human output keeps
    a bounded tail for errors, because a pipeline run logs for hours. With
    ``expect_result``, exactly one result record is required and returned.
    The child runs unbuffered so its lines reach the flow (and the
    worker journal) when they are written, not in 8 KB bursts.
    """
    command = catalog_cli_command(args)
    log(f"[{stage}] $ {' '.join(command)}")
    tail: deque[str] = deque(maxlen=CLI_OUTPUT_TAIL_LINES)
    result: JsonDict | None = None
    duplicate_result = False
    process = subprocess.Popen(
        command,
        cwd=str(cwd),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        start_new_session=True,
        env={**os.environ, "PYTHONUNBUFFERED": "1", JOB_RECORDS_ENV: "1"},
    )
    try:
        assert process.stdout is not None
        for line in process.stdout:
            rendered = line.rstrip()
            tail.append(rendered)
            log(f"[{stage}] {rendered}")
            record = parse_job_record(rendered)
            if record is None:
                continue
            payload = record["payload"]
            if record["kind"] == "progress" and progress is not None:
                progress(
                    IngestProgressReport(
                        label=payload["label"], step=payload.get("step"), total=payload.get("total")
                    )
                )
            elif record["kind"] == "result":
                duplicate_result = result is not None
                result = payload
        return_code = process.wait()
    finally:
        if process.poll() is None:
            _terminate_process_group(process)
    if return_code != 0:
        detail = "\n".join(tail).strip()
        raise IngestFlowError(
            f"{stage} exited with code {return_code}.\n{detail}".strip(),
            error_code=f"{stage}_failed",
            return_code=return_code,
        )
    if expect_result and (result is None or duplicate_result):
        raise IngestFlowError(
            f"{stage} must emit exactly one structured result record.",
            error_code=f"{stage}_result_invalid",
        )
    return result


def _terminate_process_group(process: subprocess.Popen[str]) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=30)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


@contextmanager
def catalog_ingest_lock(lock_path: Path) -> Iterator[None]:
    """Serialise ingests per catalog so two flows never edit the same CSVs at once."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _should_retry_report(_task: Any, _task_run: Any, state: State[Any]) -> bool:
    exc = state.result(raise_on_failure=False, retry_result_failure=False)
    return isinstance(exc, IngestClientError) and exc.retryable


@task
def validate_intake(incoming_dir: str, catalog_csv: str) -> str:
    csv_path = Path(catalog_csv)
    if not csv_path.is_file():
        raise IngestFlowError(f"Catalog CSV not found: {csv_path}", error_code="catalog_missing")
    return str(find_intake_source(Path(incoming_dir)))


@task
def check_duplicate(source_path: str, catalog_csv: str) -> JsonDict:
    source = Path(source_path)
    audio_hash = audio_content_sha256sum(source)
    if audio_hash is None:
        raise IngestFlowError(
            f"ffmpeg could not decode the uploaded file: {source.name}",
            error_code="undecodable_audio",
        )
    existing = catalog_hashes(Path(catalog_csv))
    return {"audio_hash": audio_hash, "duplicate": audio_hash in existing}


@task
def reject_file(source_path: str, rejected_dir: str) -> str:
    source = Path(source_path)
    target_dir = Path(rejected_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / source.name
    shutil.move(str(source), str(target))
    shutil.rmtree(source.parent / ".chunks", ignore_errors=True)
    _remove_empty_dir(source.parent)
    return str(target)


@task
def accept_file(
    source_path: str,
    accepted_dir: str,
    original_filename: str,
    audio_hash: str,
) -> str:
    """Move the upload into its own accepted directory, which becomes its Scan Root.

    One directory per intake keeps `catalog add` scoped to this single file: it
    never re-hashes earlier uploads and never picks up files left behind by a
    run that failed after this step.
    """
    source = Path(source_path)
    target_dir = Path(accepted_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / accepted_filename(original_filename, source)
    if target.exists():
        raise IngestFlowError(
            f"Accepted file already exists: {target}", error_code="accepted_exists"
        )
    shutil.move(str(source), str(target))
    write_audio_hash_sidecar(
        Path(f"{target}.audiohash"),
        hash_value=audio_hash,
        filename=target.name,
        source_file_sha256=source_file_sha256(target),
    )
    shutil.rmtree(source.parent / ".chunks", ignore_errors=True)
    _remove_empty_dir(source.parent)
    return str(target)


@task
def catalog_add(accepted_dir: str, catalog_csv: str, intake_id: str) -> None:
    progress_reporter(intake_id)(IngestProgressReport(label="catalog add"))
    run_catalog_cli(
        ["add", accepted_dir, "--csv", catalog_csv, "--no-symlink"],
        stage="catalog_add",
    )


@task
def run_pipeline(catalog_csv: str, intake_id: str, audio_hash: str) -> None:
    """Run the pipeline over the whole catalog and require the upload's own outputs.

    Exit 2 means other rows were skipped (for example an older recording whose
    source is gone); that must not fail this upload, as long as the upload
    itself was archived for playback and transcribed by every pipeline
    transcription workflow.
    """
    try:
        run_catalog_cli(
            ["run-pipeline", "--csv", catalog_csv, "--no-symlink"],
            stage="run_pipeline",
            progress=progress_reporter(intake_id),
        )
    except IngestFlowError as exc:
        if exc.return_code != EXIT_ROWS_SKIPPED:
            raise
        missing = upload_missing_outputs(Path(catalog_csv), audio_hash)
        if missing:
            raise IngestFlowError(
                f"run_pipeline skipped this upload ({audio_hash}); missing {', '.join(missing)}."
                f"\n{exc}",
                error_code="run_pipeline_failed",
                return_code=exc.return_code,
            ) from exc
        print(
            "[run_pipeline] Some other catalog rows were skipped; "
            f"the upload {audio_hash} was archived and transcribed."
        )


def upload_missing_outputs(catalog_csv: Path, audio_hash: str) -> list[str]:
    """Describe what run-pipeline did not produce for the upload; empty if nothing.

    The archived manifest (``<catalog>_loudness_archived.csv``) lists only the
    rows archive actually encoded, so a row there is the upload's playback copy.
    """
    missing = [str(path) for path in missing_pipeline_transcripts(catalog_csv, audio_hash)]
    archived_csv = catalog_csv.with_name(f"{catalog_csv.stem}_loudness_archived.csv")
    if not archived_csv.is_file() or audio_hash.lower() not in catalog_hashes(archived_csv):
        missing.append(f"the archived copy (no row in {archived_csv.name})")
    return missing


@task(retries=3, retry_delay_seconds=[5, 15, 45], retry_condition_fn=_should_retry_report)
def report_completion(intake_id: str, report: JsonDict) -> JsonDict:
    client = build_besedy_ingest_client_from_env()
    return _send_report(client, intake_id=intake_id, report=report)


def _send_report(client: BesedyIngestClient, *, intake_id: str, report: JsonDict) -> JsonDict:
    return client.report_completion(
        intake_id=intake_id,
        report=IngestCompletionReport(
            status=IngestCompletionStatus(str(report["status"])),
            audio_hash=_string_or_none(report.get("audioHash")),
            error_code=_string_or_none(report.get("errorCode")),
            removal_operation_id=_string_or_none(report.get("removalOperationId")),
            error_message=_string_or_none(report.get("errorMessage")),
        ),
    )


def build_failure_report(exc: BaseException, *, audio_hash: str | None = None) -> JsonDict:
    error_code = exc.error_code if isinstance(exc, IngestFlowError) else "ingest_failed"
    message = str(exc).strip() or exc.__class__.__name__
    return {
        "status": IngestCompletionStatus.FAILED.value,
        "audioHash": audio_hash,
        "errorCode": error_code,
        "errorMessage": message[:MAX_ERROR_MESSAGE_LENGTH],
    }


@flow(name="ingest_recording_flow", log_prints=True)
def ingest_recording_flow(
    catalog_id: str,
    intake_id: str,
    original_filename: str,
    requested_by_id: str | None = None,
) -> JsonDict:
    del requested_by_id
    original_filename = validate_original_filename(original_filename)
    paths = resolve_ingest_paths(catalog_id, intake_id)
    audio_hash: str | None = None

    with catalog_ingest_lock(paths.lock_path):
        try:
            source = validate_intake(str(paths.incoming_dir), str(paths.catalog_csv))
            progress_reporter(paths.intake_id)(IngestProgressReport(label="duplicate check"))
            identity = check_duplicate(source, str(paths.catalog_csv))
            decoded_hash = str(identity["audio_hash"])
            if identity["duplicate"]:
                reject_file(source, str(paths.rejected_dir))
                outcome: JsonDict = {
                    "status": IngestCompletionStatus.REJECTED.value,
                    "audioHash": decoded_hash,
                    "errorCode": "duplicate",
                    "errorMessage": (
                        "A recording with the same decoded audio is already in the catalog."
                    ),
                }
            else:
                # From this point the hash belongs to this intake rather than
                # an existing duplicate. Preserve it in failure reports so a
                # partial catalog add can be cleaned up safely.
                audio_hash = decoded_hash
                accepted = accept_file(
                    source, str(paths.accepted_dir), original_filename, audio_hash
                )
                catalog_add(str(paths.accepted_dir), str(paths.catalog_csv), paths.intake_id)
                # catalog add can succeed without inserting a primary row,
                # for example when a separate CLI scan wins during decoding.
                if catalog_sources(paths.catalog_csv, audio_hash) != [Path(accepted).resolve()]:
                    raise IngestFlowError(
                        "Catalog add did not register the accepted upload as its primary source.",
                        error_code="catalog_add_failed",
                    )
                run_pipeline(str(paths.catalog_csv), paths.intake_id, audio_hash)
                outcome = {
                    "status": IngestCompletionStatus.SUCCEEDED.value,
                    "audioHash": audio_hash,
                    "errorCode": None,
                    "errorMessage": None,
                }
        except Exception as exc:
            _report_failure_best_effort(paths.intake_id, exc, audio_hash=audio_hash)
            raise

    response = deliver_completion(paths.intake_id, outcome)
    if outcome["status"] == IngestCompletionStatus.SUCCEEDED.value:
        try:
            run_post_ingest_command(
                paths.catalog_id, paths.intake_id, str(outcome["audioHash"]), response
            )
        except Exception as exc:  # the ingest succeeded; the command never changes that
            print(f"[post_ingest] Failed: {exc}")
    return outcome


def deliver_completion(intake_id: str, outcome: JsonDict) -> JsonDict:
    """Keep an undelivered outcome in Prefect, independent of exception prose.

    Artifacts live in the server database, so recovery needs no worker-local
    result filesystem. Bind to this flow attempt to reject an earlier retry's
    outcome if a later attempt fails before producing one.
    """
    try:
        return report_completion(intake_id, outcome)
    except Exception as exc:
        context = FlowRunContext.get()
        if context is None or context.flow_run is None:
            raise RuntimeError("Completion delivery requires a flow context.") from exc
        persist_terminal_result(
            str(context.flow_run.id),
            {
                **job_record("result", outcome),
                "attempt": context.flow_run.run_count,
                "catalogId": context.flow_run.parameters["catalog_id"],
                "intakeId": intake_id,
            },
        )
        raise IngestFlowError(
            f"Completion report failed: {exc}", error_code="completion_report_failed"
        ) from exc


@task(retries=3, retry_delay_seconds=[5, 15, 45])
def persist_terminal_result(flow_run_id: str, record: JsonDict) -> None:
    """Retry the durable recovery write independently of the web callback."""
    with get_client(sync_client=True) as client:
        client.create_artifact(
            ArtifactCreate(type=JOB_RESULT_ARTIFACT_TYPE, flow_run_id=UUID(flow_run_id), data=record)
        )


def post_ingest_enabled(env: Mapping[str, str] = os.environ) -> bool:
    return env.get(POST_INGEST_ENABLED_ENV, "").strip() == "1"


def parse_post_ingest_command(raw: object) -> list[str] | None:
    """The post-ingest argv with its placeholders, or None when there is none.

    The value is split like a shell would split it, but never run by a shell.
    Each placeholder (``{event_id}``, ``{audio_hash}``, ``{catalog_id}``,
    ``{intake_id}``) is replaced inside the argument it appears in.
    """
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError("the post-ingest command from the web app is not a string")
    if not raw.strip():
        return None
    argv = shlex.split(raw)
    unknown = {
        name
        for argument in argv
        for name in _PLACEHOLDER_RE.findall(argument)
        if name not in POST_INGEST_PLACEHOLDERS
    }
    if unknown:
        raise ValueError(f"unknown placeholders: {', '.join(sorted(unknown))}")
    return argv


def render_post_ingest_command(template: Sequence[str], values: Mapping[str, str]) -> list[str] | None:
    """Fill the placeholders; None when the command needs a value this ingest lacks."""
    needed = {name for argument in template for name in _PLACEHOLDER_RE.findall(argument)}
    if any(name not in values for name in needed):
        return None
    return [
        _PLACEHOLDER_RE.sub(lambda match: values[match.group(1)], argument)
        for argument in template
    ]


def post_ingest_timeout_seconds(env: Mapping[str, str] = os.environ) -> int:
    raw = env.get(POST_INGEST_TIMEOUT_ENV, "").strip()
    if not raw:
        return DEFAULT_POST_INGEST_TIMEOUT_SECONDS
    value = int(raw)
    if value <= 0:
        raise ValueError(f"{POST_INGEST_TIMEOUT_ENV} must be a positive number of seconds")
    return value


def run_post_ingest_command(
    catalog_id: str,
    intake_id: str,
    audio_hash: str,
    completion: JsonDict,
    *,
    env: Mapping[str, str] = os.environ,
    log: Callable[[str], None] = print,
) -> int | None:
    """Run the admin's post-ingest command once for a newly ingested recording.

    The command comes from the completion response, so it is the one saved in
    the web app when the ingest finished, and runs only when the host env
    enables post-ingest commands. It runs after the web app accepted the
    outcome (so the recording and its event exist), once per flow run, and
    never affects the ingest result: its output goes to the flow log and a
    failure is only logged. A replayed report (``alreadyFinal``) still runs
    it, because the usual cause is a lost response to the report that was
    applied, so the command has not run yet; a rerun of the whole flow cannot
    reach this point, since the upload is then rejected as a duplicate.
    Returns the exit code, or None when nothing ran.

    Output is read on a separate thread and the wait is bounded by the
    process, not the pipe: a descendant that left the process group can hold
    stdout open after the command ended or was stopped, and must not keep the
    single ingest worker busy.
    """
    if not isinstance(completion, dict):
        completion = {}
    try:
        template = parse_post_ingest_command(completion.get("postIngestCommand"))
        approved = parse_post_ingest_command(env.get(POST_INGEST_TEMPLATE_ENV))
        timeout = post_ingest_timeout_seconds(env)
    except ValueError as exc:
        log(f"[post_ingest] Not run: {exc}")
        return None
    if template is None:
        return None
    if not post_ingest_enabled(env):
        log(
            f"[post_ingest] Not run: a command is set in the web app, but {POST_INGEST_ENABLED_ENV}=1"
            " is not set on this worker."
        )
        return None

    if template != approved:
        log(f"[post_ingest] Not run: command must match {POST_INGEST_TEMPLATE_ENV} on the worker.")
        return None

    intake = completion.get("intake")
    assigned_event_id = intake.get("eventId") if isinstance(intake, dict) else None
    # Only an event this recording created; a recording that joined an
    # existing event gets none, so an event command runs once per event.
    # Older web apps do not send the field; then the assigned event is used.
    event_id = (
        completion.get("postIngestEventId")
        if "postIngestEventId" in completion
        else assigned_event_id
    )
    values = {"audio_hash": audio_hash, "catalog_id": catalog_id, "intake_id": intake_id}
    if _positive_int(event_id):
        values["event_id"] = str(event_id)
    command = render_post_ingest_command(template, values)
    if command is None:
        if _positive_int(assigned_event_id):
            log(
                f"[post_ingest] Not run: the recording joined event {assigned_event_id}, "
                "which an earlier recording created."
            )
        else:
            log("[post_ingest] Not run: the command needs an event and this upload got none.")
        return None

    log(f"[post_ingest] $ {shlex.join(command)}")
    child_env = {key: value for key, value in env.items() if key not in POST_INGEST_WITHHELD_ENV}
    try:
        process = subprocess.Popen(
            command,
            cwd=str(Path.home()),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            text=True,
            errors="replace",
            start_new_session=True,
            env=child_env,
        )
    except OSError as exc:
        log(f"[post_ingest] Could not start the command: {exc}")
        return None

    lines: queue.Queue[str | None] = queue.Queue()

    def pump() -> None:
        assert process.stdout is not None
        try:
            for line in process.stdout:
                lines.put(line.rstrip())
        except (OSError, ValueError):
            pass
        finally:
            lines.put(None)

    reader = threading.Thread(target=pump, name="post-ingest-output", daemon=True)
    reader.start()
    deadline = time.monotonic() + timeout
    drain_until: float | None = None
    timed_out = False
    output_closed = False
    try:
        while True:
            now = time.monotonic()
            if process.poll() is None and not timed_out and now >= deadline:
                timed_out = True
                _terminate_process_group(process)
            if process.poll() is not None and drain_until is None:
                drain_until = time.monotonic() + POST_INGEST_OUTPUT_GRACE_SECONDS
            if drain_until is not None and time.monotonic() >= drain_until:
                break
            try:
                line = lines.get(timeout=0.2)
            except queue.Empty:
                continue
            if line is None:
                output_closed = True
                break
            log(f"[post_ingest] {line}")
        return_code = process.wait()
    finally:
        if process.poll() is None:
            _terminate_process_group(process)
    if not output_closed:
        log(
            "[post_ingest] Stopped reading: a process the command started still holds its"
            " output open."
        )
    if timed_out:
        log(f"[post_ingest] Stopped after the {timeout} s timeout (exit {return_code}).")
    elif return_code == 0:
        log("[post_ingest] Finished.")
    else:
        log(f"[post_ingest] Failed with exit code {return_code}; the ingest itself succeeded.")
    return return_code


def _positive_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _report_failure_best_effort(
    intake_id: str,
    exc: BaseException,
    *,
    audio_hash: str | None = None,
    removal_operation_id: str | None = None,
) -> None:
    try:
        report = build_failure_report(exc, audio_hash=audio_hash)
        if removal_operation_id:
            report["removalOperationId"] = removal_operation_id
        deliver_completion(intake_id, report)
    except Exception as report_exc:  # pragma: no cover - defensive runtime guard
        print(f"Failed to report ingest failure for intake {intake_id}: {report_exc}")


def _remove_empty_dir(path: Path) -> None:
    try:
        path.rmdir()
    except OSError:
        pass


def _string_or_none(value: object) -> str | None:
    if isinstance(value, str):
        rendered = value.strip()
        return rendered or None
    return None
