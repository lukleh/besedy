"""Tests for besedy/workflows/transcribe_gemini.py."""

from __future__ import annotations

import json
import sys
import wave
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from besedy.lib.validation.schema import validate_canonical_schema
from besedy.lib.workflow import gemini_transcript as gt
from besedy.lib.workflow.common import WORKER_EXIT_ROWS_SKIPPED
from besedy.lib.workflow.gemini_vocabulary import VocabularyFileError, load_vocabulary
from besedy.workflows import transcribe_gemini as gemini_module
from besedy.workflows.transcribe_gemini import (
    GeminiTranscribeError,
    build_response,
    extract_words,
    transcribe_file,
)
from tests.helpers.workflows import make_workflow_config

AUDIO_HASH = "d" * 64
WHEN = datetime(2026, 12, 12, 10, 0, tzinfo=UTC)


def _payload(audio_path: Path, interaction, **kwargs) -> dict:
    """The transcript the workflow builds from an interaction's stored answer."""
    kwargs.setdefault("language", "cs")
    kwargs.setdefault("language_code", "cs-CZ")
    response = build_response(
        audio_path,
        model_name="gemini-transcribe-1",
        requested_at=WHEN,
        interaction=interaction,
        **kwargs,
    )
    return gt.transcript_from_response(response, sha256="0" * 64)


def _annotation(text: str, start: float, end: float, language_code: str | None = None):
    return SimpleNamespace(
        type="word_info",
        text=text,
        start_offset=f"{start}s",
        end_offset=f"{end}s",
        language_code=language_code,
    )


def _interaction(
    annotations, *, status: str = "completed", text: str = "text", error_code: str | None = None
):
    return SimpleNamespace(
        id="interaction-1",
        status=status,
        errors=[SimpleNamespace(code=error_code, message="details")] if error_code else None,
        output_text=text,
        usage=SimpleNamespace(total_input_tokens=250, total_output_tokens=12, total_tokens=262),
        steps=[
            SimpleNamespace(content=[SimpleNamespace(annotations=None)]),
            SimpleNamespace(content=[SimpleNamespace(annotations=annotations)]),
        ],
    )


WORDS = [
    _annotation("Dobrý", 0.1, 0.4),
    _annotation("den.", 0.4, 0.8),
    _annotation("Jak", 0.9, 1.1),
    _annotation("se", 1.1, 1.1),
    _annotation("máte", 3.0, 3.4),
]


def _uploaded(state: str):
    return SimpleNamespace(
        name="files/abc",
        uri="https://example.invalid/files/abc",
        mime_type="audio/x-wav",
        state=SimpleNamespace(name=state),
        error=None,
    )


class FakeClient:
    """Stands in for the google-genai client."""

    def __init__(self, interactions: list) -> None:
        self._pending = list(interactions)
        self.created: list[dict] = []
        self.deleted: list[str] = []
        self.cancelled: list[str] = []
        self.files = SimpleNamespace(upload=self._upload, get=None, delete=self._delete)
        self.interactions = SimpleNamespace(create=self._create, get=self._get, cancel=self._cancel)

    def _upload(self, *, file: str):
        return _uploaded("ACTIVE")

    def _delete(self, *, name: str) -> None:
        self.deleted.append(name)

    def _create(self, **kwargs):
        self.created.append(kwargs)
        return self._pending.pop(0)

    def _get(self, _interaction_id: str):
        return self._pending.pop(0)

    def _cancel(self, *, id: str) -> None:
        self.cancelled.append(id)


def _write_wav(path: Path, seconds: float = 4.0) -> Path:
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(b"\0\0" * int(16000 * seconds))
    return path


def test_extract_words_reads_timed_word_annotations() -> None:
    annotations = [
        *WORDS,
        SimpleNamespace(type="other", text="x"),
        SimpleNamespace(type="word_info", text="untimed", start_offset=None, end_offset=None),
    ]

    words, untimed = extract_words(_interaction(annotations))

    assert untimed == 1
    assert [word["word"] for word in words] == ["Dobrý", "den.", "Jak", "se", "máte"]
    assert words[0]["start"] == 0.1
    assert words[1]["end"] == 0.8


def test_build_segments_splits_after_a_sentence_and_before_a_pause() -> None:
    segments = gt.build_segments(extract_words(_interaction(WORDS))[0])

    assert [segment["text"] for segment in segments] == ["Dobrý den.", "Jak se", "máte"]
    assert (segments[0]["start"], segments[0]["end"]) == (0.1, 0.8)
    assert len(segments[1]["words"]) == 2


def test_build_segments_caps_segment_length(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gt, "SEGMENT_MAX_SECONDS", 2.0)
    words = [{"word": f"w{i}", "start": i * 0.5, "end": i * 0.5 + 0.4} for i in range(10)]

    segments = gt.build_segments(words)

    assert len(segments) > 1
    assert all(segment["end"] - segment["start"] <= 2.0 for segment in segments)


def test_build_payload_is_a_valid_canonical_transcript(tmp_path: Path) -> None:
    audio_path = _write_wav(tmp_path / f"{AUDIO_HASH}.wav")

    payload = _payload(audio_path, _interaction(WORDS))

    assert validate_canonical_schema(payload) == []
    meta = payload["meta"]
    assert meta["backend"] == "gemini-transcribe"
    assert meta["duration"] == 4.0
    assert meta["num_words"] == 5
    assert meta["generation_params"]["language"] == "cs"
    assert meta["generation_params"]["language_code"] == "cs-CZ"
    assert payload["segments"][0]["confidence"] is None
    assert payload["segments"][0]["words"][0]["confidence"] is None
    assert meta["generation_params"]["usage"]["total_tokens"] == 262
    assert meta["derivation"] == {
        "version": 1,
        "steps": [{"step": "response", "file": "response.json", "sha256": "0" * 64}],
    }


def test_build_payload_records_the_detected_language_for_auto(tmp_path: Path) -> None:
    audio_path = _write_wav(tmp_path / f"{AUDIO_HASH}.wav")
    interaction = _interaction(
        [_annotation("Hello", 0.0, 0.5, "en-US"), _annotation("ahoj", 0.6, 0.9, "en")]
    )

    payload = _payload(audio_path, interaction, language=None, language_code=None)

    assert payload["meta"]["generation_params"]["language"] == "en"
    assert "language_code" not in payload["meta"]["generation_params"]


def test_transcribe_file_polls_until_done_and_deletes_the_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(gemini_module.time, "sleep", lambda _seconds: None)
    done = _interaction(WORDS)
    client = FakeClient([_interaction([], status="in_progress"), done])

    result = transcribe_file(
        client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code="cs-CZ"
    )

    assert result is done
    assert client.deleted == ["files/abc"]
    request = client.created[0]
    assert request["model"] == "gemini-transcribe-1"
    assert request["background"] is True
    assert request["generation_config"]["transcription_config"] == {
        "mode": {"type": "verbatim", "timestamp_granularities": ["word"]},
        "language_codes": ["cs-CZ"],
    }


def test_transcribe_file_omits_the_language_for_auto(tmp_path: Path) -> None:
    client = FakeClient([_interaction(WORDS)])

    transcribe_file(
        client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code=None
    )

    config = client.created[0]["generation_config"]["transcription_config"]
    assert "language_codes" not in config


def test_transcribe_file_fails_on_an_unfinished_interaction(tmp_path: Path) -> None:
    client = FakeClient([_interaction([], status="failed")])

    with pytest.raises(GeminiTranscribeError, match="ended as failed"):
        transcribe_file(
            client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code=None
        )

    assert client.deleted == ["files/abc"]


def test_transcribe_file_cancels_a_stuck_interaction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(gemini_module, "TRANSCRIBE_TIMEOUT_SECONDS", -1.0)
    client = FakeClient([_interaction([], status="in_progress")])

    with pytest.raises(GeminiTranscribeError, match="no result"):
        transcribe_file(
            client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code=None
        )

    assert client.cancelled == ["interaction-1"]
    assert client.deleted == ["files/abc"]


def test_transcribe_file_waits_for_the_upload_to_be_processed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(gemini_module.time, "sleep", lambda _seconds: None)
    client = FakeClient([_interaction(WORDS)])
    states = iter(["PROCESSING", "PROCESSING", "ACTIVE"])
    client.files.upload = lambda *, file: _uploaded(next(states))
    client.files.get = lambda *, name: _uploaded(next(states))

    transcribe_file(
        client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code=None
    )

    assert len(client.created) == 1
    assert next(states, None) is None


def test_transcribe_file_fails_on_a_failed_upload(tmp_path: Path) -> None:
    client = FakeClient([_interaction(WORDS)])
    client.files.upload = lambda *, file: _uploaded("FAILED")

    with pytest.raises(GeminiTranscribeError, match="could not process the upload"):
        transcribe_file(
            client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code=None
        )

    assert client.created == []
    assert client.deleted == ["files/abc"]


def test_transcribe_file_gives_up_on_an_upload_stuck_in_processing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(gemini_module, "TRANSCRIBE_TIMEOUT_SECONDS", -1.0)
    client = FakeClient([_interaction(WORDS)])
    client.files.upload = lambda *, file: _uploaded("PROCESSING")

    with pytest.raises(GeminiTranscribeError, match="still being processed"):
        transcribe_file(
            client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code=None
        )

    assert client.created == []
    assert client.deleted == ["files/abc"]


def test_transcribe_file_reports_the_timeout_when_cancel_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(gemini_module, "TRANSCRIBE_TIMEOUT_SECONDS", -1.0)
    client = FakeClient([_interaction([], status="in_progress")])

    def failing_cancel(*, id: str) -> None:
        raise RuntimeError("already finished")

    client.interactions.cancel = failing_cancel

    with pytest.raises(GeminiTranscribeError, match="no result"):
        transcribe_file(
            client, tmp_path / "a.wav", model_name="gemini-transcribe-1", language_code=None
        )


def test_extract_words_warns_about_untimed_words(caplog: pytest.LogCaptureFixture) -> None:
    annotations = [
        WORDS[0],
        SimpleNamespace(type="word_info", text="untimed", start_offset=None, end_offset=None),
    ]

    with caplog.at_level("WARNING"):
        words, _ = extract_words(_interaction(annotations))

    assert [word["word"] for word in words] == ["Dobrý"]
    assert "1 word(s)" in caplog.text


def test_check_staged_audio_rejects_a_bad_file_before_any_upload(tmp_path: Path) -> None:
    good = _write_wav(tmp_path / f"{AUDIO_HASH}.wav")
    not_wav = tmp_path / f"{'e' * 64}.wav"
    not_wav.write_bytes(b"not a wav file")
    stereo = tmp_path / f"{'f' * 64}.wav"
    with wave.open(str(stereo), "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(b"\0\0\0\0" * 16)
    bad_name = _write_wav(tmp_path / "not-a-hash.wav")

    gemini_module.check_staged_audio([good])
    with pytest.raises(GeminiTranscribeError, match="not a readable PCM WAV"):
        gemini_module.check_staged_audio([good, not_wav])
    with pytest.raises(ValueError, match="must be mono"):
        gemini_module.check_staged_audio([good, stereo])
    with pytest.raises(ValueError, match="Invalid audio filename"):
        gemini_module.check_staged_audio([good, bad_name])


def test_main_checks_every_file_before_creating_the_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    good = _write_wav(tmp_path / f"{AUDIO_HASH}.wav")
    bad_name = _write_wav(tmp_path / "not-a-hash.wav")
    monkeypatch.setattr(
        gemini_module, "create_client", lambda: pytest.fail("the client must not be created")
    )
    monkeypatch.setattr(sys, "argv", ["prog", "--audio", str(good), str(bad_name)])

    with pytest.raises(ValueError, match="Invalid audio filename"):
        gemini_module.main()


def test_create_client_requires_the_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    with pytest.raises(GeminiTranscribeError, match="GEMINI_API_KEY is not set"):
        gemini_module.create_client()


def _prepare_main(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, client: FakeClient, hashes: list[str]
) -> Path:
    """Point main() at one staged WAV per hash; return where the transcripts go."""
    audio_paths = [str(_write_wav(tmp_path / f"{audio_hash}.wav")) for audio_hash in hashes]
    workflow = make_workflow_config(
        workflow_id="gemini-transcribe",
        workflow_label="gemini-transcribe",
        model_name="gemini-transcribe-1",
        vad_model=None,
    )
    monkeypatch.setattr(
        gemini_module, "select_transcription_workflow", lambda *_args, **_kwargs: workflow
    )
    monkeypatch.setattr(gemini_module, "create_client", lambda: client)
    output_dir = tmp_path / "gemini-transcribe"
    monkeypatch.setattr(
        sys, "argv", ["prog", "--audio", *audio_paths, "--output-dir", str(output_dir)]
    )
    return output_dir / "gemini-transcribe-1@lang-cs"


def _drive_main(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, interaction) -> Path:
    bundle_root = _prepare_main(monkeypatch, tmp_path, FakeClient([interaction]), [AUDIO_HASH])
    assert gemini_module.main() == 0
    return bundle_root / AUDIO_HASH / "transcript.json"


def test_main_publishes_a_valid_transcript_under_the_language_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = _drive_main(monkeypatch, tmp_path, _interaction(WORDS))

    payload = json.loads(out.read_text(encoding="utf-8"))
    assert validate_canonical_schema(payload) == []
    assert payload["meta"]["transcript_text"] == "Dobrý den. Jak se máte"
    assert payload["meta"]["generation_params"]["usage"]["total_tokens"] == 262
    assert sorted(p.name for p in out.parent.iterdir()) == ["response.json", "transcript.json"]
    response = json.loads((out.parent / "response.json").read_text(encoding="utf-8"))
    assert response["format"] == gt.RESPONSE_FORMAT
    assert response["words"][0] == {"word": "Dobrý", "start": 0.1, "end": 0.4}
    assert payload["meta"]["derivation"]["steps"][0]["sha256"] == gt.sha256_of(
        out.parent / "response.json"
    )
    assert (
        gt.transcript_from_response(response, sha256=gt.sha256_of(out.parent / "response.json"))
        == payload
    )


def test_main_keeps_an_earlier_answer(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    out = _drive_main(monkeypatch, tmp_path, _interaction(WORDS))
    first = (out.parent / "response.json").read_bytes()
    stamp = json.loads(first)["requested_at"]
    monkeypatch.setattr(gemini_module, "datetime", SimpleNamespace(now=lambda tz: WHEN))
    _drive_main(monkeypatch, tmp_path, _interaction(WORDS[:2]))

    previous = out.parent / "previous"
    tag = gt._stamp(stamp)
    assert sorted(p.name for p in previous.iterdir()) == [
        f"response-{tag}.json",
        f"transcript-{tag}.json",
    ]
    assert (previous / f"response-{tag}.json").read_bytes() == first
    assert json.loads(out.read_text(encoding="utf-8"))["meta"]["num_words"] == 2


def test_main_accepts_a_recording_without_speech(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = _drive_main(monkeypatch, tmp_path, _interaction([], text=""))

    assert json.loads(out.read_text(encoding="utf-8"))["segments"] == []


@pytest.mark.parametrize(
    ("unusable", "message"),
    [
        (_interaction([], status="incomplete"), "ended as incomplete"),
        (_interaction([], status="failed", error_code="INTERNAL"), "failed; INTERNAL: details"),
        (_interaction([], text="Dobrý den."), "without word timings"),
    ],
)
def test_main_skips_a_recording_the_service_cannot_transcribe(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    unusable,
    message: str,
) -> None:
    other_hash = "e" * 64
    client = FakeClient([unusable, _interaction(WORDS)])
    bundle_root = _prepare_main(monkeypatch, tmp_path, client, [AUDIO_HASH, other_hash])
    # main() replaces the root handlers, caplog's included
    monkeypatch.setattr(gemini_module.logging, "basicConfig", lambda **_kwargs: None)

    assert gemini_module.main() == WORKER_EXIT_ROWS_SKIPPED

    assert [path.name for path in bundle_root.iterdir()] == [other_hash]
    assert message in caplog.text
    assert f"Not transcribed: {AUDIO_HASH}" in caplog.text


def test_main_stops_on_an_error_of_the_service(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = FakeClient([])
    sent: list[str] = []

    def out_of_quota(**_kwargs):
        sent.append("request")
        raise RuntimeError("429 RESOURCE_EXHAUSTED")

    client.interactions.create = out_of_quota
    _prepare_main(monkeypatch, tmp_path, client, [AUDIO_HASH, "e" * 64])

    with pytest.raises(RuntimeError, match="RESOURCE_EXHAUSTED"):
        gemini_module.main()
    assert len(sent) == 1


@pytest.mark.parametrize(
    ("status", "error_code"),
    [("failed", "RESOURCE_EXHAUSTED"), ("failed", "quota_exceeded"), ("budget_exceeded", None)],
)
def test_main_stops_when_an_interaction_ends_on_an_account_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: str, error_code: str | None
) -> None:
    client = FakeClient([_interaction([], status=status, error_code=error_code)])
    _prepare_main(monkeypatch, tmp_path, client, [AUDIO_HASH, "e" * 64])

    with pytest.raises(RuntimeError, match=error_code or status):
        gemini_module.main()
    assert len(client.created) == 1


def test_load_vocabulary_skips_comments_blanks_and_repeats(tmp_path: Path) -> None:
    path = tmp_path / "terms.txt"
    path.write_text("# Names\nNovák\n\n  Horní Lhota  \nNovák\n", encoding="utf-8-sig")
    assert load_vocabulary(path) == ["Novák", "Horní Lhota"]


@pytest.mark.parametrize(
    ("content", "message"),
    [("# nothing\n", "lists no terms"), ("\n".join(f"t{i}" for i in range(1001)), "at most 1000")],
)
def test_load_vocabulary_rejects_an_unusable_list(
    tmp_path: Path, content: str, message: str
) -> None:
    path = tmp_path / "terms.txt"
    path.write_text(content, encoding="utf-8")
    with pytest.raises(VocabularyFileError, match=message):
        load_vocabulary(path)
    with pytest.raises(VocabularyFileError, match="Cannot read"):
        load_vocabulary(tmp_path / "missing.txt")


def test_transcribe_file_sends_the_vocabulary(tmp_path: Path) -> None:
    client = FakeClient([_interaction(WORDS)])

    transcribe_file(
        client,
        tmp_path / "a.wav",
        model_name="gemini-transcribe-1",
        language_code="cs-CZ",
        vocabulary=["Novák"],
    )

    config = client.created[0]["generation_config"]["transcription_config"]
    assert config["custom_vocabulary"] == ["Novák"]


def test_the_answer_records_which_vocabulary_was_used(tmp_path: Path) -> None:
    audio = _write_wav(tmp_path / f"{AUDIO_HASH}.wav")

    def params(vocabulary: list[str] | None) -> dict:
        return _payload(audio, _interaction(WORDS), vocabulary=vocabulary)["meta"][
            "generation_params"
        ]

    assert params(["Novák"])["vocabulary_terms"] == 1
    assert len(params(["Novák"])["vocabulary_sha256"]) == 64
    assert "vocabulary_terms" not in params(None)


def test_store_response_never_overwrites(tmp_path: Path) -> None:
    gt.store_response(tmp_path, {"format": gt.RESPONSE_FORMAT})
    with pytest.raises(gt.ResponseError, match="never overwritten"):
        gt.store_response(tmp_path, {"format": gt.RESPONSE_FORMAT})


def test_transcript_from_response_rejects_another_format() -> None:
    with pytest.raises(gt.ResponseError):
        gt.transcript_from_response({"format": "other"}, sha256=None)


def test_main_builds_a_missing_transcript_from_the_stored_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = _drive_main(monkeypatch, tmp_path, _interaction(WORDS))
    first = out.read_bytes()
    out.unlink()

    def no_request(*_args, **_kwargs):
        raise AssertionError("the service was asked again")

    monkeypatch.setattr(gemini_module, "transcribe_file", no_request)
    _drive_main(monkeypatch, tmp_path, _interaction(WORDS))

    assert out.read_bytes() == first
    assert not (out.parent / "previous").exists()
