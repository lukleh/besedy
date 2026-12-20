from __future__ import annotations

import json
import shutil
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from threading import Event

import pytest

import besedy.lib.rag_chunk_corpus as rag_chunk_corpus
import besedy.lib.rag_colbert as rag_colbert
from besedy.lib.rag_bundle import default_colbert_active_pointer_path
from besedy.lib.rag_chunk_store import list_chunks
from besedy.lib.rag_colbert import sync_colbert_index
from besedy.lib.rag_colbert_source_state import read_source_state


class WhitespaceTokenCounter:
    model_name = "test-whitespace"

    @staticmethod
    def count_text(text: str) -> int:
        return max(len(text.split()), 1)

    def count_texts(self, texts: list[str]) -> list[int]:
        return [self.count_text(text) for text in texts]


def _write_transcript(
    path: Path, segments: list[dict[str, object]], *, backend: str = "faster-whisper"
) -> None:
    payload = {
        "meta": {
            "backend": backend,
            "model": "large-v3",
            "audio_filepath": f"/tmp/{path.parent.name}.wav",
            "duration": max((float(seg["end"]) for seg in segments), default=0.0),
            "generation_params": {},
        },
        "segments": segments,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8")


@pytest.fixture
def fake_colbert_worker(monkeypatch: pytest.MonkeyPatch):
    seen_commands: list[tuple[str, dict[str, object]]] = []

    def fake_run_colbert_worker(
        *,
        command: str,
        payload: dict[str, object],
        **_kwargs: object,
    ) -> dict[str, object]:
        seen_commands.append((command, payload))
        if command == "build-index":
            Path(str(payload["colbert_index_dir"])).mkdir(parents=True, exist_ok=True)
            return {
                "token_audit": {
                    "tokenizer_name": "jinaai/jina-colbert-v2",
                    "doc_maxlen": 384,
                    "chunk_count": 1,
                    "max_tokens": 8,
                    "p95_tokens": 8.0,
                    "overflow_count": 0,
                    "overflow_fraction": 0.0,
                }
            }
        if command == "audit-tokens":
            texts = [str(text) for text in payload.get("texts", [])]
            return {
                "tokenizer_name": "jinaai/jina-colbert-v2",
                "doc_maxlen": int(payload.get("doc_maxlen", 384)),
                "chunk_count": len(texts),
                "max_tokens": max((len(text.split()) for text in texts), default=0),
                "p95_tokens": float(max((len(text.split()) for text in texts), default=0)),
                "overflow_count": 0,
                "overflow_fraction": 0.0,
            }
        if command == "add-to-index":
            return {
                "added_chunk_ids": [
                    str(row["chunk_id"]) for row in payload.get("rows", []) if isinstance(row, dict)
                ]
            }
        if command == "delete-from-index":
            return {"deleted_chunk_ids": list(payload.get("chunk_ids", []))}
        raise AssertionError(f"Unexpected worker command: {command}")

    monkeypatch.setattr(
        rag_chunk_corpus,
        "get_chunk_token_counter",
        lambda *args, **kwargs: WhitespaceTokenCounter(),
    )
    monkeypatch.setattr(rag_colbert, "_run_colbert_worker", fake_run_colbert_worker)
    return seen_commands


@pytest.mark.parametrize("existing_empty", [True, False])
def test_sync_colbert_index_bootstraps_bundle_and_writes_source_state(
    existing_empty: bool,
    tmp_path: Path,
    fake_colbert_worker,
) -> None:
    transcripts_root = tmp_path / "transcripts_20260206_120000"
    audio_hash = "a" * 64
    _write_transcript(
        transcripts_root
        / "faster-whisper"
        / "large-v3@silero_vad_v6@lang-cs"
        / audio_hash
        / "transcript.json",
        [
            {"start": 0.0, "end": 1.0, "text": "rozpocet a finance"},
            {"start": 1.0, "end": 2.0, "text": "danovy plan dnes"},
        ],
    )

    bundle_dir = tmp_path / "bundle"
    if existing_empty:
        bundle_dir.mkdir()
    result = sync_colbert_index(
        workflow_group_id="wg-bootstrap",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )

    assert result.sync_mode == "bootstrap"
    assert result.hashes_added == 1
    rows = read_source_state(bundle_dir / "source_state.sqlite")
    assert sorted(rows) == [audio_hash]
    assert rows[audio_hash].chunk_count == 1


def test_sync_colbert_index_skips_unchanged_scope_without_worker_mutations(
    tmp_path: Path,
    fake_colbert_worker,
) -> None:
    transcripts_root = tmp_path / "transcripts_20260206_120001"
    audio_hash = "b" * 64
    transcript_path = (
        transcripts_root
        / "faster-whisper"
        / "large-v3@silero_vad_v6@lang-cs"
        / audio_hash
        / "transcript.json"
    )
    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "rozpocet a finance"}],
    )

    bundle_dir = tmp_path / "bundle"
    sync_colbert_index(
        workflow_group_id="wg-unchanged",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )
    fake_colbert_worker.clear()

    result = sync_colbert_index(
        workflow_group_id="wg-unchanged",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )

    assert result.sync_mode == "incremental"
    assert result.hashes_unchanged == 1
    assert fake_colbert_worker == []


@pytest.mark.parametrize("mode", ["bootstrap", "noop", "incremental", "rebuild"])
def test_sync_json_reports_elapsed_and_executed_phase_timings(
    tmp_path: Path, fake_colbert_worker, monkeypatch: pytest.MonkeyPatch, capsys, mode: str
) -> None:
    from types import SimpleNamespace

    from besedy.commands.catalog import rag_colbert_index as command

    transcripts_root = tmp_path / "transcripts_20260206_120010"
    backend = "faster-whisper/large-v3@silero_vad_v6@lang-cs"
    audio_hash = "a" * 64
    transcript = transcripts_root / backend / audio_hash / "transcript.json"
    _write_transcript(transcript, [{"start": 0.0, "end": 1.0, "text": "original text"}])
    request = command.RagColbertIndexRequest(
        group="wg-timings",
        backend=backend,
        transcripts_root=transcripts_root,
        index_dir=tmp_path / "bundle",
        model="jinaai/jina-colbert-v2",
        runtime="docker",
        rebuild=mode == "rebuild",
        json=True,
    )
    if mode != "bootstrap":
        sync_colbert_index(
            workflow_group_id="wg-timings",
            backend_key=backend,
            transcripts_root=transcripts_root,
            index_dir=request.index_dir,
        )
    if mode == "incremental":
        _write_transcript(transcript, [{"start": 0.0, "end": 1.0, "text": "updated text"}])

    elapsed = [0.0]
    clock = SimpleNamespace(perf_counter=lambda: elapsed[0])
    monkeypatch.setattr(rag_colbert, "time", clock)
    monkeypatch.setattr(command, "time", clock)
    original_lock = rag_colbert._colbert_scope_lock

    @contextmanager
    def lock_with_wait(path):
        with original_lock(path):
            elapsed[0] += 7.0
            yield

    monkeypatch.setattr(rag_colbert, "_colbert_scope_lock", lock_with_wait)

    def delayed(function, seconds):
        def call(**kwargs):
            result = function(**kwargs)
            elapsed[0] += seconds
            return result

        return call

    for name, seconds in (
        ("discover_transcript_sources", 1.0),
        ("_copy_bundle_to_staging", 2.0),
        ("_cutover_staged_bundle", 5.0),
    ):
        monkeypatch.setattr(rag_colbert, name, delayed(getattr(rag_colbert, name), seconds))
    original_worker = rag_colbert._run_colbert_worker

    def worker(**kwargs):
        result = original_worker(**kwargs)
        elapsed[0] += {
            "build-index": 5.0,
            "add-to-index": 3.0,
            "delete-from-index": 3.0,
            "audit-tokens": 4.0,
        }[kwargs["command"]]
        return result

    monkeypatch.setattr(rag_colbert, "_run_colbert_worker", worker)

    assert command.handle_rag_colbert_index(request) == 0

    captured = capsys.readouterr()
    payload = json.loads(captured.out)
    assert captured.err == ""
    assert payload["index_dir"] == str(request.index_dir)
    assert payload["hashes_discovered"] == 1
    expected = {"discovery": 1.0}
    if mode in ("bootstrap", "rebuild"):
        expected["full_rebuild"] = 6.0
    elif mode == "incremental":
        expected.update(bundle_copy=2.0, index_update=6.0, token_audit=4.0, activation=5.0)
    assert payload["phase_timings_seconds"] == expected
    assert payload["elapsed_seconds"] == sum(expected.values()) + 7.0
    # Timings describe this invocation; a subsequent no-op must not inherit them.
    meta = json.loads((request.index_dir / "index_meta.json").read_text())
    assert "phase_timings_seconds" not in meta
    assert "elapsed_seconds" not in meta


def test_sync_colbert_index_updates_one_audio_hash_incrementally(
    tmp_path: Path,
    fake_colbert_worker,
) -> None:
    transcripts_root = tmp_path / "transcripts_20260206_120002"
    audio_hash = "c" * 64
    transcript_path = (
        transcripts_root
        / "faster-whisper"
        / "large-v3@silero_vad_v6@lang-cs"
        / audio_hash
        / "transcript.json"
    )
    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "prvni text"}],
    )

    bundle_dir = tmp_path / "bundle"
    sync_colbert_index(
        workflow_group_id="wg-update",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )
    original_source_state = read_source_state(bundle_dir / "source_state.sqlite")[audio_hash]
    fake_colbert_worker.clear()

    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "zmeneny text s vice slovy"}],
    )

    result = sync_colbert_index(
        workflow_group_id="wg-update",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
        target_audio_hash=audio_hash,
    )

    commands = [command for command, _payload in fake_colbert_worker]
    assert "delete-from-index" in commands
    assert "add-to-index" in commands
    assert "audit-tokens" in commands
    assert result.hashes_updated == 1
    assert result.chunks_deleted == 1
    assert result.chunks_inserted == 1
    updated_source_state = read_source_state(bundle_dir / "source_state.sqlite")[audio_hash]
    assert (
        updated_source_state.transcript_fingerprint != original_source_state.transcript_fingerprint
    )
    staged_chunks = list_chunks(path=bundle_dir / "chunk_store.sqlite")
    assert staged_chunks[0].text == "zmeneny text s vice slovy"


def test_sync_colbert_index_rejects_missing_fts_without_changing_serving_bundle(
    tmp_path: Path,
    fake_colbert_worker,
) -> None:
    transcripts_root = tmp_path / "transcripts_20260206_120005"
    backend_root = transcripts_root / "faster-whisper" / "large-v3@silero_vad_v6@lang-cs"
    first_audio_hash = "f" * 64
    second_audio_hash = "1" * 64
    _write_transcript(
        backend_root / first_audio_hash / "transcript.json",
        [{"start": 0.0, "end": 1.0, "text": "puvodni hledatelny zaznam"}],
    )

    bundle_dir = tmp_path / "bundle"
    sync_colbert_index(
        workflow_group_id="wg-legacy-fts",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )
    with sqlite3.connect(bundle_dir / "chunk_store.sqlite") as connection:
        connection.execute("DROP TABLE chunks_fts")
        connection.execute("DROP TABLE chunk_store_metadata")

    _write_transcript(
        backend_root / second_audio_hash / "transcript.json",
        [{"start": 0.0, "end": 1.0, "text": "nove pridany rozhovor"}],
    )

    with pytest.raises(ValueError, match="--rebuild"):
        sync_colbert_index(
            workflow_group_id="wg-legacy-fts",
            backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
            transcripts_root=transcripts_root,
            index_dir=bundle_dir,
        )
    assert len(list_chunks(path=bundle_dir / "chunk_store.sqlite")) == 1
    with sqlite3.connect(bundle_dir / "chunk_store.sqlite") as connection:
        assert (
            connection.execute("SELECT 1 FROM sqlite_master WHERE name='chunks_fts'").fetchone()
            is None
        )


def test_sync_colbert_index_passes_runtime_override_to_final_token_audit(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(
        rag_chunk_corpus,
        "get_chunk_token_counter",
        lambda *args, **kwargs: WhitespaceTokenCounter(),
    )

    seen_runtimes: list[tuple[str, str | None]] = []

    def fake_run_colbert_worker(
        *,
        command: str,
        payload: dict[str, object],
        runtime_override: str | None = None,
        **_kwargs: object,
    ) -> dict[str, object]:
        seen_runtimes.append((command, runtime_override))
        if command == "build-index":
            Path(str(payload["colbert_index_dir"])).mkdir(parents=True, exist_ok=True)
            return {
                "token_audit": {
                    "tokenizer_name": "jinaai/jina-colbert-v2",
                    "doc_maxlen": 384,
                    "chunk_count": 1,
                    "max_tokens": 2,
                    "p95_tokens": 2.0,
                    "overflow_count": 0,
                    "overflow_fraction": 0.0,
                }
            }
        if command == "audit-tokens":
            texts = [str(text) for text in payload.get("texts", [])]
            return {
                "tokenizer_name": "jinaai/jina-colbert-v2",
                "doc_maxlen": int(payload.get("doc_maxlen", 384)),
                "chunk_count": len(texts),
                "max_tokens": max((len(text.split()) for text in texts), default=0),
                "p95_tokens": float(max((len(text.split()) for text in texts), default=0)),
                "overflow_count": 0,
                "overflow_fraction": 0.0,
            }
        if command == "add-to-index":
            return {"added_chunk_ids": [str(row["chunk_id"]) for row in payload.get("rows", [])]}
        if command == "delete-from-index":
            return {"deleted_chunk_ids": list(payload.get("chunk_ids", []))}
        raise AssertionError(f"Unexpected worker command: {command}")

    monkeypatch.setattr(rag_colbert, "_run_colbert_worker", fake_run_colbert_worker)

    transcripts_root = tmp_path / "transcripts_20260206_120004"
    audio_hash = "e" * 64
    transcript_path = (
        transcripts_root
        / "faster-whisper"
        / "large-v3@silero_vad_v6@lang-cs"
        / audio_hash
        / "transcript.json"
    )
    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "puvodni text"}],
    )

    bundle_dir = tmp_path / "bundle"
    sync_colbert_index(
        workflow_group_id="wg-runtime",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )
    seen_runtimes.clear()

    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "novy text pro audit"}],
    )

    sync_colbert_index(
        workflow_group_id="wg-runtime",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
        runtime="docker-indexer",
        target_audio_hash=audio_hash,
    )

    assert seen_runtimes == [
        ("delete-from-index", "docker-indexer"),
        ("add-to-index", "docker-indexer"),
        ("audit-tokens", "docker-indexer"),
    ]


@pytest.mark.parametrize("deny_cleanup", [False, True])
def test_sync_colbert_index_updates_symlink_and_active_pointer_for_default_bundle(
    deny_cleanup: bool,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    fake_colbert_worker,
) -> None:
    monkeypatch.setattr(
        "besedy.lib.rag_bundle.DEFAULT_COLBERT_BUNDLE_ROOT", tmp_path / "rag_colbert"
    )
    transcripts_root = tmp_path / "transcripts_20260206_120003"
    audio_hash = "d" * 64
    transcript_path = (
        transcripts_root
        / "faster-whisper"
        / "large-v3@silero_vad_v6@lang-cs"
        / audio_hash
        / "transcript.json"
    )
    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "puvodni text"}],
    )

    first_result = sync_colbert_index(
        workflow_group_id="wg-default",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
    )
    first_bundle_dir = Path(first_result.index_dir).resolve()
    fake_colbert_worker.clear()
    stale_bundle_dir = first_bundle_dir.parent / "index_19990101_000000"
    stale_bundle_dir.mkdir()
    if deny_cleanup:
        protected = first_bundle_dir.parent / "index_19990101_000000_01"
        protected.mkdir()
        original_rmtree = shutil.rmtree

        def guarded_rmtree(path, *args, **kwargs):
            if path == protected:
                raise PermissionError("cleanup denied")
            return original_rmtree(path, *args, **kwargs)

        monkeypatch.setattr(shutil, "rmtree", guarded_rmtree)
    # a folder newer than the live bundle may belong to a run still writing it
    newer_bundle_dir = first_bundle_dir.parent / "index_29990101_000000"
    newer_bundle_dir.mkdir()

    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "novy text"}],
    )
    second_result = sync_colbert_index(
        workflow_group_id="wg-default",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        target_audio_hash=audio_hash,
    )

    second_bundle_dir = Path(second_result.index_dir).resolve()
    assert second_bundle_dir != first_bundle_dir
    assert second_bundle_dir.is_dir()
    if deny_cleanup:
        assert protected.is_dir()
        assert protected.name in caplog.text
        assert "cleanup denied" in caplog.text
    assert first_bundle_dir.is_dir()  # the replaced bundle stays for rollback
    assert not stale_bundle_dir.exists()
    assert newer_bundle_dir.is_dir()

    fake_colbert_worker.clear()
    _write_transcript(
        transcript_path,
        [{"start": 0.0, "end": 1.0, "text": "treti text"}],
    )
    third_result = sync_colbert_index(
        workflow_group_id="wg-default",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        transcripts_root=transcripts_root,
        target_audio_hash=audio_hash,
    )
    assert Path(third_result.index_dir).resolve() not in {first_bundle_dir, second_bundle_dir}
    assert not first_bundle_dir.exists()
    assert second_bundle_dir.is_dir()

    pointer_path = default_colbert_active_pointer_path(
        workflow_group_id="wg-default",
        backend_key="faster-whisper/large-v3@silero_vad_v6@lang-cs",
        colbert_model="jinaai/jina-colbert-v2",
    )
    payload = json.loads(pointer_path.read_text(encoding="utf-8"))
    assert Path(second_result.index_dir).is_symlink()
    assert payload["index_dir"] == str(Path(second_result.index_dir) / "colbert_index")


def test_sync_colbert_index_carries_a_published_correction_into_the_bundle(
    tmp_path: Path,
    fake_colbert_worker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The incremental path chunks a corrected transcript that lives outside the
    transcripts root, which is how a publication reaches search."""
    import hashlib

    catalog_id = "20260206_120003"
    transcripts_root = tmp_path / f"transcripts_{catalog_id}"
    audio_hash = "d" * 64
    backend = "faster-whisper/large-v3@silero_vad_v6@lang-cs"
    workflow, model = backend.split("/")
    _write_transcript(
        transcripts_root / workflow / model / audio_hash / "transcript.json",
        [{"start": 0.0, "end": 1.0, "text": "machine words"}],
    )
    corrections_root = tmp_path / "corrections"
    monkeypatch.setenv("BESEDY_CORRECTIONS_ROOT", str(corrections_root))

    bundle_dir = tmp_path / "bundle"
    sync_colbert_index(
        workflow_group_id=catalog_id,
        backend_key=backend,
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )
    fake_colbert_worker.clear()

    corrected = (
        corrections_root
        / f"corrections_{catalog_id}"
        / "11111111-1111-1111-1111-111111111111"
        / "publications"
        / "22222222-2222-2222-2222-222222222222"
        / "transcript.json"
    )
    _write_transcript(corrected, [{"start": 0.0, "end": 1.0, "text": "corrected human words"}])
    pointer_dir = corrections_root / f"corrections_{catalog_id}" / "index-sources"
    pointer_dir.mkdir(parents=True, exist_ok=True)
    (pointer_dir / f"{audio_hash}.json").write_text(
        json.dumps(
            {
                "schema_version": 2,
                "workflow_group_id": catalog_id,
                "audio_hash": audio_hash,
                "workspace_id": "11111111-1111-1111-1111-111111111111",
                "publication_id": "22222222-2222-2222-2222-222222222222",
                "state": "activating",
                "backend": backend,
                "transcript_path": str(corrected.relative_to(corrections_root)),
                "artifact_sha256": hashlib.sha256(corrected.read_bytes()).hexdigest(),
                "updated_at": "2026-09-20T00:00:00.000Z",
            }
        ),
        encoding="utf-8",
    )

    result = sync_colbert_index(
        workflow_group_id=catalog_id,
        backend_key=backend,
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
        target_audio_hash=audio_hash,
    )

    assert result.hashes_updated == 1
    state = read_source_state(bundle_dir / "source_state.sqlite")[audio_hash]
    assert state.transcript_path == str(corrected)
    staged_chunks = list_chunks(path=bundle_dir / "chunk_store.sqlite")
    assert [chunk.text for chunk in staged_chunks] == ["corrected human words"]


def test_queued_sync_resolves_source_after_rollback_pointer_change(
    tmp_path: Path,
    fake_colbert_worker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An older publish run must not cut over its pre-rollback source."""
    import hashlib

    catalog_id = "20260206_120004"
    audio_hash = "e" * 64
    backend = "faster-whisper/large-v3@silero_vad_v6@lang-cs"
    transcripts_root = tmp_path / f"transcripts_{catalog_id}"
    machine_path = (
        transcripts_root
        / "faster-whisper"
        / "large-v3@silero_vad_v6@lang-cs"
        / audio_hash
        / "transcript.json"
    )
    _write_transcript(machine_path, [{"start": 0.0, "end": 1.0, "text": "machine words"}])
    bundle_dir = tmp_path / "bundle"
    corrections_root = tmp_path / "corrections"
    monkeypatch.setenv("BESEDY_CORRECTIONS_ROOT", str(corrections_root))

    sync_colbert_index(
        workflow_group_id=catalog_id,
        backend_key=backend,
        transcripts_root=transcripts_root,
        index_dir=bundle_dir,
    )

    corrected = (
        corrections_root
        / f"corrections_{catalog_id}"
        / "workspace"
        / "publications"
        / "publication"
        / "transcript.json"
    )
    _write_transcript(corrected, [{"start": 0.0, "end": 1.0, "text": "corrected words"}])
    pointer_dir = corrections_root / f"corrections_{catalog_id}" / "index-sources"
    pointer_dir.mkdir(parents=True)
    pointer_path = pointer_dir / f"{audio_hash}.json"
    pointer_path.write_text(
        json.dumps(
            {
                "schema_version": 2,
                "workflow_group_id": catalog_id,
                "audio_hash": audio_hash,
                "workspace_id": "workspace",
                "publication_id": "publication",
                "state": "activating",
                "backend": backend,
                "transcript_path": str(corrected.relative_to(corrections_root)),
                "artifact_sha256": hashlib.sha256(corrected.read_bytes()).hexdigest(),
                "updated_at": "2026-09-20T00:00:00.000Z",
            }
        ),
        encoding="utf-8",
    )

    waiting_for_lock = Event()
    release_lock = Event()
    original_lock = rag_colbert._colbert_scope_lock

    @contextmanager
    def pause_before_lock(lock_path: Path):
        waiting_for_lock.set()
        if not release_lock.wait(timeout=10):
            raise TimeoutError("Sync did not resume after rollback")
        with original_lock(lock_path):
            yield

    monkeypatch.setattr(rag_colbert, "_colbert_scope_lock", pause_before_lock)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(
            sync_colbert_index,
            workflow_group_id=catalog_id,
            backend_key=backend,
            transcripts_root=transcripts_root,
            index_dir=bundle_dir,
            target_audio_hash=audio_hash,
        )
        try:
            assert waiting_for_lock.wait(timeout=10)
            pointer_path.unlink()  # Rollback restores the machine source.
        finally:
            release_lock.set()
        result = future.result(timeout=30)

    assert result.hashes_unchanged == 1
    assert read_source_state(bundle_dir / "source_state.sqlite")[audio_hash].transcript_path == str(
        machine_path
    )
    assert [chunk.text for chunk in list_chunks(path=bundle_dir / "chunk_store.sqlite")] == [
        "machine words"
    ]


@pytest.mark.parametrize("recordings", [3, 50])
@pytest.mark.parametrize("change_target", [False, True])
def test_targeted_sync_reads_only_its_transcript(
    tmp_path: Path,
    fake_colbert_worker,
    monkeypatch: pytest.MonkeyPatch,
    recordings: int,
    change_target: bool,
) -> None:
    transcripts_root = tmp_path / "transcripts_20260206_120006"
    backend = "faster-whisper/large-v3@silero_vad_v6@lang-cs"
    backend_root = transcripts_root / backend
    hashes = [f"{index:064x}" for index in range(recordings)]
    paths = [backend_root / audio_hash / "transcript.json" for audio_hash in hashes]
    for path in paths:
        _write_transcript(path, [{"start": 0.0, "end": 1.0, "text": "original text"}])
    kwargs = {
        "workflow_group_id": "wg-targeted-reads",
        "backend_key": backend,
        "transcripts_root": transcripts_root,
        "index_dir": tmp_path / "bundle",
    }
    sync_colbert_index(**kwargs)
    before = read_source_state(tmp_path / "bundle" / "source_state.sqlite")
    # The single-recording operation must leave unrelated changed recordings
    # for the next scope sync, without reading or fingerprinting their content.
    _write_transcript(paths[-1], [{"start": 0.0, "end": 1.0, "text": "unrelated edit"}])
    if change_target:
        _write_transcript(paths[0], [{"start": 0.0, "end": 1.0, "text": "requested edit"}])
    original_load = rag_chunk_corpus.load_json_utf8
    reads: list[Path] = []

    def load(path):
        reads.append(path)
        assert path == paths[0], "unrelated transcript was parsed during targeted refresh"
        return original_load(path)

    monkeypatch.setattr(rag_chunk_corpus, "load_json_utf8", load)

    result = sync_colbert_index(**kwargs, target_audio_hash=hashes[0])

    assert len(reads) == (2 if change_target else 1)
    assert result.hashes_discovered == 1
    assert result.hashes_updated == int(change_target)
    after = read_source_state(tmp_path / "bundle" / "source_state.sqlite")
    assert len(after) == recordings
    assert after[hashes[-1]] == before[hashes[-1]]


def test_explicit_rebuild_preserves_live_bundle_on_worker_failure(
    tmp_path, fake_colbert_worker, monkeypatch
):
    backend = "faster-whisper/large-v3@silero_vad_v6@lang-cs"
    root = tmp_path / "transcripts_20260206_120006"
    bundle = tmp_path / "bundle"
    _write_transcript(root / backend / ("a" * 64) / "transcript.json",
                      [{"start": 0.0, "end": 1.0, "text": "source text"}])
    scope = dict(workflow_group_id="wg", backend_key=backend, transcripts_root=root, index_dir=bundle)
    sync_colbert_index(**scope)
    before = {p: p.read_bytes() for p in bundle.rglob("*") if p.is_file()}

    def fail(**kwargs):
        raise RuntimeError("indexer unavailable")

    monkeypatch.setattr(rag_colbert, "_run_colbert_worker", fail)
    with pytest.raises(RuntimeError, match="indexer unavailable"):
        sync_colbert_index(**scope, rebuild=True)
    assert before == {p: p.read_bytes() for p in bundle.rglob("*") if p.is_file()}
    assert not list(tmp_path.glob("bundle.staging*"))


def test_explicit_sync_never_replaces_unidentified_directory(tmp_path, fake_colbert_worker):
    backend = "faster-whisper/large-v3@silero_vad_v6@lang-cs"
    root = tmp_path / "transcripts_20260206_120006"
    bundle = tmp_path / "bundle"
    bundle.write_text("preserve")
    _write_transcript(root / backend / ("a" * 64) / "transcript.json",
                      [{"start": 0.0, "end": 1.0, "text": "source text"}])
    with pytest.raises(ValueError, match="--index-dir must be a directory"):
        sync_colbert_index(workflow_group_id="wg", backend_key=backend,
                           transcripts_root=root, index_dir=bundle)
    assert bundle.read_text() == "preserve"
    bundle.unlink()
    bundle.mkdir()
    (bundle / "unrelated").write_text("preserve")
    with pytest.raises(ValueError, match="Cannot verify"):
        sync_colbert_index(workflow_group_id="wg", backend_key=backend,
                           transcripts_root=root, index_dir=bundle)
    assert (bundle / "unrelated").read_text() == "preserve"
    assert not fake_colbert_worker


@pytest.mark.parametrize("mode", ["bootstrap", "requested-rebuild", "incompatible"])
def test_targeted_full_rebuild_keeps_full_scope_counts(
    tmp_path: Path, fake_colbert_worker, mode: str
) -> None:
    transcripts_root = tmp_path / "transcripts_20260206_120007"
    backend = "faster-whisper/large-v3@silero_vad_v6@lang-cs"
    hashes = ["a" * 64, "b" * 64]
    for audio_hash in hashes:
        _write_transcript(
            transcripts_root / backend / audio_hash / "transcript.json",
            [{"start": 0.0, "end": 1.0, "text": "full scope text"}],
        )
    kwargs = {
        "workflow_group_id": "wg-targeted-rebuild",
        "backend_key": backend,
        "transcripts_root": transcripts_root,
        "index_dir": tmp_path / "bundle",
    }
    if mode != "bootstrap":
        sync_colbert_index(**kwargs)
        (transcripts_root / backend / hashes[1] / "transcript.json").unlink()
        hashes[1] = "c" * 64
        _write_transcript(
            transcripts_root / backend / hashes[1] / "transcript.json",
            [{"start": 0.0, "end": 1.0, "text": "new recording"}],
        )

    result = sync_colbert_index(
        **kwargs,
        target_audio_hash=hashes[0],
        rebuild=mode == "requested-rebuild",
        index_bsize=123 if mode == "incompatible" else rag_colbert.DEFAULT_INDEX_BSIZE,
    )

    assert result.sync_mode == ("bootstrap" if mode == "bootstrap" else "rebuild")
    assert result.hashes_discovered == 2
    assert result.hashes_added == (2 if mode == "bootstrap" else 1)
    assert result.hashes_updated == (0 if mode == "bootstrap" else 1)
    assert result.hashes_removed == (0 if mode == "bootstrap" else 1)
    assert set(read_source_state(tmp_path / "bundle" / "source_state.sqlite")) == set(hashes)


def test_classify_target_hash_outside_scope_removes_its_stale_row() -> None:
    """A withdrawn or removed recording is deleted from the bundle, not refused.

    After a withdrawal the recording's correction pointer is gone, and when it
    was frozen from a backend outside the search scope it has no machine
    transcript there either. The single-hash sync the withdrawal waits on
    then has to remove what the bundle still holds for it.
    """
    from types import SimpleNamespace

    from besedy.lib.rag_colbert_sync_support import _classify_sources

    stale = SimpleNamespace(
        audio_hash="a" * 64,
        transcript_path="/corrections/corrections_x/ws/publications/p/transcript.json",
        transcript_fingerprint="f" * 64,
    )
    classification = _classify_sources(
        current_sources={},
        previous_rows={"a" * 64: stale},  # type: ignore[dict-item]
        force=False,
        target_audio_hash="a" * 64,
    )
    assert classification.removed == [stale]
    assert not classification.added and not classification.updated

    absent = _classify_sources(
        current_sources={},
        previous_rows={},
        force=False,
        target_audio_hash="a" * 64,
    )
    assert not absent.removed and not absent.added and not absent.updated


def test_switching_bundles_keeps_a_link_target_outside_the_bundle_folder(tmp_path: Path) -> None:
    from besedy.lib.rag_colbert_artifacts import _prune_old_bundles, _switch_default_bundle

    root = tmp_path / "bundles"
    root.mkdir()
    elsewhere = tmp_path / "index_20250101_000000"
    sibling = tmp_path / "index_20240101_000000"
    sibling.mkdir()
    elsewhere.mkdir()
    link = root / "index"
    link.symlink_to(elsewhere)
    new_bundle = root / "index_20260101_000000"
    new_bundle.mkdir()

    replaced = _switch_default_bundle(exposed_index_dir=link, bundle_dir=new_bundle)
    _prune_old_bundles(previous=replaced, bundle_dir=new_bundle)

    assert link.resolve() == new_bundle.resolve()
    assert elsewhere.is_dir()
    assert sibling.is_dir()


@pytest.mark.parametrize("previous_name", ["index_20260101_000000", "index_manual"])
def test_switch_preserves_unmanaged_directories(tmp_path: Path, previous_name: str) -> None:
    from besedy.lib.rag_colbert_artifacts import _prune_old_bundles, _switch_default_bundle

    previous = tmp_path / previous_name
    previous.mkdir()
    link = tmp_path / "index"
    link.symlink_to(previous)
    new_bundle = tmp_path / "index_20260102_000000"
    new_bundle.mkdir()
    backup = tmp_path / "index_2024_manual_backup"
    backup.mkdir()
    notes = backup / "notes"
    notes.write_text("keep", encoding="utf-8")
    stale = tmp_path / "index_20250101_000000_01"
    stale.mkdir()

    replaced = _switch_default_bundle(exposed_index_dir=link, bundle_dir=new_bundle)
    _prune_old_bundles(previous=replaced, bundle_dir=new_bundle)

    assert stale.exists() == (previous_name == "index_manual")
    assert notes.read_text(encoding="utf-8") == "keep"
