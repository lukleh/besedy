"""The life of a catalog on real audio, with only the backend containers faked.

``catalog create`` and ``run-pipeline``, then what happens to a catalog later:
new files, a failed backend, a lost playback copy, a moved source, a removal.
Every catalog step runs for real (ffprobe/ffmpeg for the catalog, loudness,
staging and archive; the transcript export in Python). The GPU backends run in
Docker in production, so ``docker`` invocations are replaced by a fake that
writes what the container would: a ``transcript.json`` per staged file for
faster-whisper, a ``speakers.json`` for pyannote, and the voice embeddings and
clusters for cluster-speakers. The argv the pipeline builds for those
containers still has to name the right output directory and audio files, or the
fake writes nothing and the assertions fail.

It needs ffmpeg, hence ``integration``.
"""

from __future__ import annotations

import csv
import json
import os
import shutil
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import NamedTuple

import pytest

from besedy.cli import catalog as catalog_cli
from besedy.config import settings
from besedy.core.paths import (
    PYANNOTE_DIARIZATION_MODEL_NAME,
    require_valid_hash_stem,
    resolve_transcripts_parent,
)
from besedy.lib.audio import normalize as normalize_module
from besedy.lib.audio.probe import measure_audio_duration_seconds
from besedy.lib.audio.quality import analyze_loudness
from besedy.lib.runtime import backend_runtime
from besedy.lib.workflow import runner as runner_module
from besedy.lib.workflow.common import EXIT_ROWS_SKIPPED
from besedy.lib.workflow.config import get_transcription_workflows, select_transcription_workflow
from besedy.lib.workflow.paths import (
    missing_pipeline_transcripts,
    path_builder,
    sanitize_model_identifier,
    setup_diarization_output_dir,
)
from besedy.workflows import transcribe_gemini as gemini_module
from tests.helpers.audio import create_tone_wav, get_wav_info
from tests.helpers.transcript import (
    create_diarization_json,
    create_transcript_with_words,
    write_transcript_json,
)

pytestmark = pytest.mark.integration

REPO_ROOT = Path(__file__).resolve().parents[1]
CONTRACT = json.loads((REPO_ROOT / "contracts" / "catalog-csv.json").read_text(encoding="utf-8"))
FASTER_WHISPER_SCRIPT = "/besedy/workflows/transcribe_faster_whisper.py"
GEMINI_SCRIPT = "/besedy/workflows/transcribe_gemini.py"
PYANNOTE_SCRIPT = "/besedy/workflows/diarize_pyannote.py"
CLUSTER_SCRIPT = "/besedy/core/cluster_speakers.py"

# On the latest catalog, as an operator runs it.
RUN_PIPELINE = ["run-pipeline", "--skip-rag-colbert-index"]

PIPELINE_WORKFLOW = """\
[[transcription_workflows]]
workflow_id = "faster-whisper"
workflow_label = "faster-whisper"
model = "large-v3"
vad_model = "silero_vad_v6"
language = "cs"

"""


def _write_config(tmp_path: Path, text_root: Path, audio_root: Path) -> Path:
    """The example config with one pipeline transcription workflow."""
    example = (REPO_ROOT / "besedy.toml.example").read_text(encoding="utf-8")
    start = example.index("[[transcription_workflows]]")
    end = example.index("[vad]")
    config_text = example[:start] + PIPELINE_WORKFLOW + example[end:]
    # Speaker detection on, so the pyannote and cluster-speakers steps run too.
    assert config_text.count("speakers = false") == 1
    config_text = config_text.replace("speakers = false", "speakers = true")
    for key, value in (("audio_artifacts_dir", audio_root), ("text_data_dir", text_root)):
        placeholder = f'{key} = ""'
        assert config_text.count(placeholder) == 1, f"{placeholder} not found once in the example"
        config_text = config_text.replace(placeholder, f'{key} = "{value}"')
    path = tmp_path / "besedy.toml"
    path.write_text(config_text, encoding="utf-8")
    return path


def _script_args(argv: list[str], script_suffix: str) -> list[str] | None:
    for index, token in enumerate(argv):
        if token.endswith(script_suffix):
            return argv[index + 1 :]
    return None


def _option(args: list[str], name: str) -> str:
    return args[args.index(name) + 1]


def _optional(args: list[str], name: str) -> str | None:
    return _option(args, name) if name in args else None


def _audio_files(args: list[str]) -> list[Path]:
    start = args.index("--audio") + 1
    files: list[Path] = []
    for token in args[start:]:
        if token.startswith("--"):
            break
        files.append(Path(token))
    return files


class FakeBackends:
    """Stand-in for `docker compose run` of the backend images."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.transcribed_hashes: list[str] = []
        self.kill_next_transcription = False

    def run(self, argv: list[str]) -> int:
        if (args := _script_args(argv, FASTER_WHISPER_SCRIPT)) is not None:
            self.calls.append("faster-whisper")
            # Name the output folder from the argv the way the script does
            # (resolve_bundle_root in besedy/workflows/transcribe_faster_whisper.py).
            workflow = replace(
                select_transcription_workflow("faster-whisper"),
                model_name=_option(args, "--model"),
                vad_model=_optional(args, "--vad-model"),
                align_model=None,
                language=_option(args, "--language"),
            )
            bundle_root = Path(_option(args, "--output-dir")) / workflow.output_component(
                sanitize_model_identifier
            )
            for audio in _audio_files(args):
                self.transcribed_hashes.append(require_valid_hash_stem(audio))
                write_transcript_json(
                    bundle_root / require_valid_hash_stem(audio) / "transcript.json",
                    create_transcript_with_words(words=["Dobrý", "den", audio.stem[:8]]),
                )
                if self.kill_next_transcription:
                    self.kill_next_transcription = False
                    return 137
            return 0
        if (args := _script_args(argv, GEMINI_SCRIPT)) is not None:
            self.calls.append("gemini-transcribe")
            with pytest.MonkeyPatch.context() as patch:
                patch.setattr(sys, "argv", ["transcribe_gemini.py", *args])
                return gemini_module.main()  # the real worker; the test fakes the service
        if (args := _script_args(argv, PYANNOTE_SCRIPT)) is not None:
            self.calls.append("pyannote")
            output_root = Path(_option(args, "--output-dir"))
            for audio in _audio_files(args):
                output_dir, _ = setup_diarization_output_dir(
                    output_root, audio, PYANNOTE_DIARIZATION_MODEL_NAME
                )
                (output_dir / "speakers.json").write_text(
                    json.dumps(create_diarization_json(["SPEAKER_00", "SPEAKER_01"])),
                    encoding="utf-8",
                )
            return 0
        if (args := _script_args(argv, CLUSTER_SCRIPT)) is not None:
            self.calls.append("cluster-speakers")
            speakers = Path(_option(args, "--input-dir")).glob("*/speakers.json")
            hashes = sorted(path.parent.name for path in speakers)
            for audio_hash in hashes:
                # One cache file per recording (besedy/lib/speakers/cache.py).
                cached = (
                    Path(_option(args, "--embedding-cache-dir"))
                    / "embedding"
                    / "file"
                    / audio_hash
                    / "embeddings.json"
                )
                if not cached.exists():
                    cached.parent.mkdir(parents=True)
                    cached.write_text("{}", encoding="utf-8")
            clusters = {
                "metadata": {"num_files": len(hashes)},
                "speakers": [{"file_id": audio_hash} for audio_hash in hashes],
            }
            Path(_option(args, "--output")).write_text(json.dumps(clusters), encoding="utf-8")
            return 0
        raise AssertionError(f"unexpected container run: {argv}")


@pytest.fixture
def pipeline_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    # Set for one test at a time to keep its files: the web reads them in
    # web/scripts/pipeline-output-smoke.ts. The catalog CSVs hold absolute
    # paths, so the test has to run where the files stay.
    if kept_output := os.environ.get("BESEDY_PIPELINE_OUTPUT_DIR"):
        tmp_path = Path(kept_output)
        tmp_path.mkdir(parents=True)
    # Both data roots exist on a real host; the pipeline does not create them.
    text_root = tmp_path / "text"
    audio_root = tmp_path / "audio"
    text_root.mkdir()
    audio_root.mkdir()
    # The data roots come from the config only, as on a host: conftest's
    # session-wide overrides would otherwise win over it.
    monkeypatch.delenv("BESEDY_TEXT_DATA_ROOT", raising=False)
    monkeypatch.delenv("BESEDY_AUDIO_ARTIFACTS_ROOT", raising=False)
    monkeypatch.setenv("BESEDY_CONFIG", str(_write_config(tmp_path, text_root, audio_root)))
    # Keep every XDG directory the run touches inside tmp_path: building a
    # backend argv creates cache directories under XDG_CACHE_HOME.
    for name in ("XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"):
        monkeypatch.setenv(name, str(tmp_path / name.lower()))
    # Staging writes ffmpeg logs to a directory resolved at import time, so
    # the XDG_STATE_HOME above is too late for it.
    monkeypatch.setattr(normalize_module, "CONVERSION_LOG_DIR", tmp_path / "logs" / "ffmpeg")
    settings.reset_config()

    backends = FakeBackends()
    real_run = subprocess.run
    real_popen = subprocess.Popen

    def fake_run(argv, *args, **kwargs):  # type: ignore[no-untyped-def]
        if list(argv)[:1] == ["docker"]:
            return subprocess.CompletedProcess(argv, backends.run(list(argv)))
        return real_run(argv, *args, **kwargs)

    def fake_popen(argv, *args, **kwargs):  # type: ignore[no-untyped-def]
        if list(argv)[:1] == ["docker"]:
            code = backends.run(list(argv))
            return real_popen([sys.executable, "-c", f"raise SystemExit({code})"])
        return real_popen(argv, *args, **kwargs)

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(subprocess, "Popen", fake_popen)
    # Docker itself may be absent where the test runs; the containers are faked.
    monkeypatch.setattr(backend_runtime, "_docker_runtime_ready", lambda **_kwargs: (True, None))
    # The CLI and the workflow launcher install process-wide signal handlers.
    monkeypatch.setattr(catalog_cli, "install_signal_handlers", lambda: None)
    monkeypatch.setattr(runner_module, "install_signal_handlers", lambda: None)
    # Two pyannote groups regardless of the host's GPU, so the parallel
    # (Popen) launch path runs and the launch sequence is fixed.
    monkeypatch.setattr(runner_module, "calculate_parallel_instances", lambda *_a, **_k: 2)
    yield tmp_path, text_root, audio_root, backends
    settings.reset_config()


def _header(path: Path) -> list[str]:
    with path.open(encoding="utf-8", newline="") as handle:
        return next(csv.reader(handle))


def _rows(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as handle:
        return list(csv.DictReader(handle))


class ProcessedCatalog(NamedTuple):
    csv: Path
    talk: Path
    talk_hash: str
    lecture: Path
    lecture_hash: str
    data_roots: tuple[Path, Path]

    def derived_csv(self, suffix: str) -> Path:
        return self.csv.with_name(f"{self.csv.stem}{suffix}.csv")

    def files_of(self, audio_hash: str) -> dict[Path, tuple[int, bytes]]:
        """The files the pipeline made for one recording, with their write time and content.

        Playback copies are named by the first 8 characters of the hash.
        """
        return {
            path: (path.stat().st_mtime_ns, path.read_bytes())
            for root in self.data_roots
            for path in root.rglob("*")
            if audio_hash[:8] in str(path) and path.is_file()
        }

    def assert_holds_exactly(self, *hashes: str) -> None:
        """Every CSV lists just these recordings, and each has all of its files."""
        for suffix in ("", "_loudness", "_loudness_normalized", "_loudness_archived"):
            listed = [row["Hash"] for row in _rows(self.derived_csv(suffix))]
            assert sorted(listed) == sorted(hashes), suffix
        for audio_hash in hashes:
            assert sorted(path.suffix for path in self.files_of(audio_hash)) == [
                *[".json"] * 3,  # the transcript, its speakers and their voice embeddings
                *[".m4a", ".srt", ".txt", ".vtt", ".wav", ".webm"],
            ]


@pytest.fixture
def processed(pipeline_env, require_ffmpeg) -> ProcessedCatalog:  # type: ignore[no-untyped-def]
    """A catalog of two source folders after its first run.

    The talk is what a recorder leaves: compressed, 44.1 kHz stereo, far below
    the target level and in a subfolder. The lecture already has the staged format.
    """
    tmp_path, text_root, audio_root, _backends = pipeline_env
    talk = tmp_path / "recorder" / "2026" / "talk.mp3"
    lecture = tmp_path / "dictaphone" / "lecture.wav"
    talk.parent.mkdir(parents=True)
    lecture.parent.mkdir()
    tone = "sine=frequency=440:sample_rate=44100:duration=3,volume=-30dB"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", tone, "-ac", "2", str(talk)], check=True
    )
    create_tone_wav(lecture, frequency=660.0, duration_seconds=3.0)

    assert catalog_cli.main(["create", str(tmp_path / "recorder")]) == 0
    assert catalog_cli.main(["add", str(lecture.parent)]) == 0
    assert catalog_cli.main(RUN_PIPELINE) == 0
    (catalog_csv,) = (text_root / "catalogs").glob("audio_catalog_2*_*[0-9].csv")
    hashes = {row["Full Path"]: row["Hash"] for row in _rows(catalog_csv)}
    return ProcessedCatalog(
        csv=catalog_csv,
        talk=talk,
        talk_hash=hashes[str(talk)],
        lecture=lecture,
        lecture_hash=hashes[str(lecture)],
        data_roots=(text_root, audio_root),
    )


def _assert_check_finds_nothing_missing(capsys) -> None:  # type: ignore[no-untyped-def]
    capsys.readouterr()
    assert catalog_cli.main(["check"]) == 0
    report = capsys.readouterr().out
    assert "Pipeline incomplete" not in report
    # The search index is the one step these runs skip.
    repairs = [line for line in report.splitlines() if "Run: just catalog" in line]
    assert [line for line in repairs if "rag-colbert-index" not in line] == []


def test_catalog_create_then_run_pipeline_produces_what_the_web_reads(
    pipeline_env, processed, capsys
) -> None:  # type: ignore[no-untyped-def]
    *_, backends = pipeline_env
    catalog_csv = processed.csv
    timestamp = catalog_csv.stem.removeprefix("audio_catalog_")

    # Catalog CSVs carry every column the web sync reads.
    metadata_rows = _rows(catalog_csv)
    hashes = sorted(row["Hash"] for row in metadata_rows)
    assert len(hashes) == 2 and len(set(hashes)) == 2
    assert set(CONTRACT["metadata"]) <= set(_header(catalog_csv))
    assert {row["Hash Algorithm"] for row in metadata_rows} == {CONTRACT["hashAlgorithm"]}
    archived_csv = catalog_csv.with_name(f"audio_catalog_{timestamp}_loudness_archived.csv")
    assert set(CONTRACT["archived"]) <= set(_header(archived_csv))

    # Staged 16 kHz WAVs and both playback copies for every recording.
    normalized = _rows(catalog_csv.with_name(f"audio_catalog_{timestamp}_loudness_normalized.csv"))
    assert sorted(row["Hash"] for row in normalized) == hashes
    assert all(Path(row["Full Path"]).is_file() for row in normalized)
    archived = {row["Hash"]: row for row in _rows(archived_csv)}
    assert sorted(archived) == hashes
    for row in archived.values():
        assert Path(row["Compressed Path"]).suffix == ".webm"
        assert Path(row["Compressed Path"]).is_file()
        assert Path(row["Compressed AAC Path"]).is_file()

    # Whatever the source was, the models get 16 kHz mono and a listener the
    # whole recording at the target level. A steady tone lands right on -16
    # LUFS; the accepted -20 to -12 would hide a stereo source ending 3 dB low.
    source_loudness, _ = analyze_loudness(processed.talk)
    assert float(source_loudness["integrated_loudness_lufs"] or "nan") < -40
    for row in normalized:
        copies = archived[row["Hash"]]
        staged = get_wav_info(Path(row["Full Path"]))
        assert (staged.sample_rate, staged.channels) == (16000, 1)
        for path in (row["Full Path"], copies["Compressed Path"], copies["Compressed AAC Path"]):
            loudness, error = analyze_loudness(Path(path))
            assert error is None
            assert float(loudness["integrated_loudness_lufs"] or "nan") == pytest.approx(-16, abs=1)
            assert measure_audio_duration_seconds(Path(path)) == pytest.approx(3, abs=0.1)

    # Transcripts, their exported sidecars, and diarization per recording.
    transcripts_root = resolve_transcripts_parent() / f"transcripts_{timestamp}"
    (workflow,) = get_transcription_workflows(workflow_id="faster-whisper")
    for audio_hash in hashes:
        transcript = path_builder(workflow).artifact_path(audio_hash, transcripts_root)
        assert transcript.is_file()
        for suffix in ("txt", "srt", "vtt"):
            assert (transcript.parent / f"transcript.{suffix}").stat().st_size > 0
        speakers = (
            transcripts_root
            / "speaker_diarization"
            / PYANNOTE_DIARIZATION_MODEL_NAME
            / audio_hash
            / "speakers.json"
        )
        assert speakers.is_file()

    assert backends.calls == ["faster-whisper", "pyannote", "pyannote", "cluster-speakers"]

    # The integrity check reads what the pipeline wrote and finds it complete.
    _assert_check_finds_nothing_missing(capsys)


def test_added_recording_is_processed_and_the_others_are_left_alone(
    pipeline_env, processed, capsys
) -> None:  # type: ignore[no-untyped-def]
    *_, backends = pipeline_env
    old_hashes = {processed.talk_hash, processed.lecture_hash}
    old_files = {audio_hash: processed.files_of(audio_hash) for audio_hash in old_hashes}
    create_tone_wav(processed.talk.with_name("evening.wav"), frequency=880.0, duration_seconds=3.0)
    copy = processed.lecture.with_name("backup of lecture.wav")
    shutil.copyfile(processed.lecture, copy)

    # Without a path it scans the source folders the catalog already knows.
    assert catalog_cli.main(["add"]) == 0
    (added,) = [row for row in _rows(processed.csv) if row["Hash"] not in old_hashes]
    assert added["Filename"] == "evening.wav"
    (duplicate,) = _rows(processed.derived_csv("_duplicates"))
    assert duplicate["Hash"] == processed.lecture_hash
    assert duplicate["Original Path"] == str(processed.lecture)
    assert duplicate["Duplicate Path"] == str(copy)

    csvs = {path: path.read_bytes() for path in processed.csv.parent.glob("*.csv")}
    assert catalog_cli.main(["add"]) == 0
    assert {path: path.read_bytes() for path in processed.csv.parent.glob("*.csv")} == csvs

    backends.transcribed_hashes.clear()
    assert catalog_cli.main(RUN_PIPELINE) == 0
    assert backends.transcribed_hashes == [added["Hash"]]
    processed.assert_holds_exactly(*old_hashes, added["Hash"])
    for audio_hash, files in old_files.items():
        assert processed.files_of(audio_hash) == files
    _assert_check_finds_nothing_missing(capsys)


def test_a_killed_backend_fails_the_run_and_the_next_run_does_the_missing_work(
    pipeline_env, processed
) -> None:  # type: ignore[no-untyped-def]
    *_, backends = pipeline_env
    for name, frequency in (("morning", 770.0), ("evening", 880.0)):
        source = processed.talk.with_name(f"{name}.wav")
        create_tone_wav(source, frequency=frequency, duration_seconds=3.0)
    assert catalog_cli.main(["add"]) == 0
    hashes = {row["Hash"] for row in _rows(processed.csv)}
    backends.calls.clear()
    backends.transcribed_hashes.clear()

    # Killed after its first transcript, as when the host runs out of memory.
    backends.kill_next_transcription = True
    assert catalog_cli.main(RUN_PIPELINE) == 1
    assert backends.calls == ["faster-whisper"]
    (finished,) = backends.transcribed_hashes
    kept_files = {audio_hash: processed.files_of(audio_hash) for audio_hash in hashes}

    assert catalog_cli.main(RUN_PIPELINE) == 0
    assert set(backends.transcribed_hashes[1:]) == hashes - {
        finished,
        processed.talk_hash,
        processed.lecture_hash,
    }
    processed.assert_holds_exactly(*hashes)
    for audio_hash, files in kept_files.items():
        assert files.items() <= processed.files_of(audio_hash).items()


def test_check_reports_a_lost_playback_copy_and_the_next_run_restores_it(
    pipeline_env, processed, capsys
) -> None:  # type: ignore[no-untyped-def]
    *_, backends = pipeline_env
    (webm,) = [path for path in processed.files_of(processed.talk_hash) if path.suffix == ".webm"]
    lecture_files = processed.files_of(processed.lecture_hash)
    backends.transcribed_hashes.clear()
    webm.unlink()

    capsys.readouterr()
    catalog_cli.main(["check"])
    report = capsys.readouterr().out
    assert f"{processed.talk_hash[:12]}...  {webm}: file missing" in report
    assert "Run: just catalog archive" in report

    assert catalog_cli.main(RUN_PIPELINE) == 0
    assert measure_audio_duration_seconds(webm) == pytest.approx(3, abs=0.1)
    processed.assert_holds_exactly(processed.talk_hash, processed.lecture_hash)
    assert processed.files_of(processed.lecture_hash) == lecture_files
    assert backends.transcribed_hashes == []
    _assert_check_finds_nothing_missing(capsys)


def test_check_reports_a_damaged_aac_copy_and_the_backfill_repairs_it(processed, capsys) -> None:
    (copy,) = [path for path in processed.files_of(processed.talk_hash) if path.suffix == ".m4a"]
    copy.write_bytes(b"")

    capsys.readouterr()
    catalog_cli.main(["check"])
    report = capsys.readouterr().out
    assert f"{processed.talk_hash[:12]}...  {copy}: file holds no audio" in report
    assert "Run: just catalog archive --backfill-aac" in report

    assert catalog_cli.main(["archive", "--backfill-aac"]) == 0
    assert measure_audio_duration_seconds(copy) == pytest.approx(3, abs=0.1)
    _assert_check_finds_nothing_missing(capsys)


def test_a_moved_source_is_followed_and_a_deleted_one_is_cleaned(processed, capsys) -> None:
    moved = processed.talk.parent.with_name("sorted") / processed.talk.name
    moved.parent.mkdir()
    processed.talk.rename(moved)
    processed.lecture.unlink()
    talk_files = processed.files_of(processed.talk_hash)

    assert catalog_cli.main(["add"]) == 0
    assert catalog_cli.main(["clean", "--execute"]) == 0

    assert processed.files_of(processed.talk_hash) == talk_files
    # Playback copies and voice embeddings stay on disk (a known gap of `clean`).
    left = [path.name for path in processed.files_of(processed.lecture_hash)]
    assert not [n for n in left if n.startswith(("transcript", "speakers")) or n.endswith(".wav")]

    # A lost playback copy is made again from the new path, in its old place.
    (webm,) = [path for path in talk_files if path.suffix == ".webm"]
    webm.unlink()
    assert catalog_cli.main(RUN_PIPELINE) == 0
    processed.assert_holds_exactly(processed.talk_hash)
    assert processed.files_of(processed.talk_hash).keys() == talk_files.keys()
    assert [row["Full Path"] for row in _rows(processed.csv)] == [str(moved)]
    _assert_check_finds_nothing_missing(capsys)


def test_a_removed_recording_leaves_nothing_behind(processed, capsys) -> None:
    # The duplicates CSV names the recording too.
    shutil.copyfile(processed.talk, processed.talk.with_name("backup of talk.mp3"))
    assert catalog_cli.main(["add"]) == 0
    lecture_files = processed.files_of(processed.lecture_hash)

    remove = ["remove", "--hash", processed.talk_hash, "--delete-source", "--execute"]
    assert catalog_cli.main(remove) == 0

    assert not processed.talk.exists()
    assert processed.files_of(processed.talk_hash) == {}
    for path in processed.csv.parent.glob("*.csv"):
        assert processed.talk_hash[:8] not in path.read_text(encoding="utf-8"), path.name
    assert processed.files_of(processed.lecture_hash) == lecture_files

    # The speaker clusters named it until this run built them again.
    assert catalog_cli.main(RUN_PIPELINE) == 0
    processed.assert_holds_exactly(processed.lecture_hash)
    text_root, _audio_root = processed.data_roots
    for path in text_root.rglob("*"):
        if path.is_file():
            assert processed.talk_hash not in path.read_text(encoding="utf-8"), path.name
    _assert_check_finds_nothing_missing(capsys)


def test_pipeline_remeasures_incomplete_loudness_before_transcription(
    pipeline_env, require_ffmpeg, capsys
) -> None:  # type: ignore[no-untyped-def]
    tmp_path, text_root, audio_root, backends = pipeline_env
    sources = tmp_path / "sources"
    sources.mkdir()
    create_tone_wav(sources / "complete.wav", frequency=440.0, duration_seconds=3.0)
    create_tone_wav(sources / "incomplete.wav", frequency=660.0, duration_seconds=3.0)
    assert catalog_cli.main(["create", str(sources)]) == 0
    (catalog_csv,) = sorted((text_root / "catalogs").glob("audio_catalog_2*_*[0-9].csv"))
    timestamp = catalog_csv.stem.removeprefix("audio_catalog_")
    source_rows = _rows(catalog_csv)
    incomplete = next(row for row in source_rows if Path(row["Full Path"]).name == "incomplete.wav")
    # Incomplete cached measurements must be recomputed before staging.
    loudness_csv = catalog_csv.with_name(f"{catalog_csv.stem}_loudness.csv")
    with loudness_csv.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(
            handle,
            fieldnames=list(dict.fromkeys([*_header(catalog_csv), "integrated_loudness_lufs"])),
        )
        writer.writeheader()
        writer.writerow({**incomplete, "integrated_loudness_lufs": "-24"})

    result = catalog_cli.main(
        [
            "run-pipeline",
            "--csv",
            str(catalog_csv),
            "--skip-rag-colbert-index",
            "--skip-derived",
        ]
    )

    assert result == 0
    normalized = _rows(catalog_csv.with_name(f"{catalog_csv.stem}_loudness_normalized.csv"))
    assert {row["Hash"] for row in normalized} == {row["Hash"] for row in source_rows}
    assert set(backends.transcribed_hashes) == {row["Hash"] for row in source_rows}
    assert (audio_root / f"audio_staged_{timestamp}" / f"{incomplete['Hash']}.wav").is_file()


@pytest.mark.parametrize("duration", ["", "00:00:00"])
def test_a_recording_without_a_usable_duration_does_not_block_the_others(
    pipeline_env, require_ffmpeg, capsys, duration
) -> None:  # type: ignore[no-untyped-def]
    tmp_path, text_root, _audio_root, _backends = pipeline_env
    sources = tmp_path / "sources"
    sources.mkdir()
    for name, frequency in (("bad", 440.0), ("good", 660.0)):
        create_tone_wav(sources / f"{name}.wav", frequency=frequency, duration_seconds=3.0)
    assert catalog_cli.main(["create", str(sources)]) == 0
    (catalog_csv,) = (text_root / "catalogs").glob("audio_catalog_2*_*[0-9].csv")
    fieldnames = _header(catalog_csv)
    rows = _rows(catalog_csv)
    for row in rows:
        if row["Full Path"].endswith("bad.wav"):
            row["Duration"] = duration
    with catalog_csv.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)
    good = next(row["Hash"] for row in rows if row["Full Path"].endswith("good.wav"))

    for _ in range(2):  # The second run finds everything else already done.
        capsys.readouterr()
        assert catalog_cli.main(RUN_PIPELINE) == EXIT_ROWS_SKIPPED
        assert "bad.wav" in capsys.readouterr().err
        assert missing_pipeline_transcripts(catalog_csv, good) == []
        archived = catalog_csv.with_name(f"{catalog_csv.stem}_loudness_archived.csv")
        assert [row["Hash"] for row in _rows(archived)] == [good]


def test_a_recording_gemini_cannot_finish_does_not_fail_an_upload(
    pipeline_env, require_ffmpeg, monkeypatch
) -> None:  # type: ignore[no-untyped-def]
    tmp_path, text_root, _audio_root, backends = pipeline_env
    config_path = tmp_path / "besedy.toml"
    gemini_workflow = """\
[[transcription_workflows]]
workflow_id = "gemini-transcribe"
workflow_label = "gemini-transcribe"
model = "gemini-transcribe-1"
language = "cs"

"""
    config_text = config_path.read_text(encoding="utf-8")
    assert PIPELINE_WORKFLOW in config_text
    config_path.write_text(
        config_text.replace(PIPELINE_WORKFLOW, gemini_workflow), encoding="utf-8"
    )
    settings.reset_config()
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")

    sources = tmp_path / "sources"
    sources.mkdir()
    for name, frequency in (("one", 440.0), ("two", 660.0)):
        create_tone_wav(sources / f"{name}.wav", frequency=frequency, duration_seconds=3.0)
    assert catalog_cli.main(["create", str(sources)]) == 0
    (catalog_csv,) = sorted((text_root / "catalogs").glob("audio_catalog_2*_*[0-9].csv"))
    hashes = {row["Hash"] for row in _rows(catalog_csv)}
    sent: list[str] = []

    def transcribe_file(_client, audio_path, **_kwargs):  # type: ignore[no-untyped-def]
        # Staging is parallel, so either can come first; the first one is stuck.
        sent.append(audio_path.stem)
        if audio_path.stem == sent[0]:
            raise gemini_module.GeminiTranscribeError(f"{audio_path.name}: ended as incomplete")
        return SimpleNamespace(id="interaction", steps=[], output_text="")

    monkeypatch.setattr(gemini_module, "create_client", lambda: None)
    monkeypatch.setattr(gemini_module, "transcribe_file", transcribe_file)
    run_pipeline = ["run-pipeline", "--csv", str(catalog_csv), "--skip-rag-colbert-index"]

    assert catalog_cli.main(run_pipeline) == EXIT_ROWS_SKIPPED
    assert len(sent) == 2 and set(sent) == hashes
    stuck, upload = sent
    # What the ingest of an upload checks after this exit code.
    assert missing_pipeline_transcripts(catalog_csv, upload) == []
    (missing,) = missing_pipeline_transcripts(catalog_csv, stuck)
    assert missing.parent.name == stuck
    archived_csv = catalog_csv.with_name(f"{catalog_csv.stem}_loudness_archived.csv")
    assert {row["Hash"] for row in _rows(archived_csv)} == hashes
    # The steps after transcription ran too.
    assert backends.calls[-1] == "cluster-speakers"

    # Only the unfinished recording is sent again.
    assert catalog_cli.main(run_pipeline) == EXIT_ROWS_SKIPPED
    assert sent == [stuck, upload, stuck]
