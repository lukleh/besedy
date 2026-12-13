"""What gemini-transcribe stores for a recording, and how the transcript follows from it.

The service is paid per request, so its answer is kept as it came back, in a
file of its own that is written once and never changed::

    <transcripts root>/gemini-transcribe/<model component>/<audio hash>/
        response.json                          the service's answer for the whole recording
        requests/<start>-<length>/response.json   answers for stretches sent again
        review.json                            the correction applied, if any
        transcript.json                        the transcript everything reads
        previous/                              earlier answers and transcripts, when a
                                               recording is transcribed again

``transcript.json`` is derived: ``meta.derivation`` lists, in order, every file
and step it was made from, with each file's SHA-256, so the transcript can be
rebuilt from those files (see ``besedy/lib/gemini_finish/derive.py``).
"""

from __future__ import annotations

import hashlib
import json
from collections import Counter
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from besedy.lib.data.atomic_io import atomic_write_text
from besedy.lib.data.transcript_conversion import normalize_segments

RESPONSE_FILE = "response.json"
TRANSCRIPT_FILE = "transcript.json"
REVIEW_FILE = "review.json"
REQUESTS_DIR = "requests"
PREVIOUS_DIR = "previous"
RESPONSE_FORMAT = "gemini-transcribe-response/1"
DERIVATION_VERSION = 1

# The service returns words only. A segment ends after sentence punctuation,
# before a pause, or when it would grow past the maximum length.
SENTENCE_END = (".", "?", "!", "…")
SEGMENT_PAUSE_SECONDS = 1.0
SEGMENT_MAX_SECONDS = 30.0


class ResponseError(ValueError):
    """A stored response is not one this code reads."""


def build_segments(words: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Group timed words into segments."""
    groups: list[list[Mapping[str, Any]]] = []
    current: list[Mapping[str, Any]] = []
    for word in words:
        if current:
            sentence_ended = current[-1]["word"].endswith(SENTENCE_END)
            paused = word["start"] - current[-1]["end"] > SEGMENT_PAUSE_SECONDS
            too_long = word["end"] - current[0]["start"] > SEGMENT_MAX_SECONDS
            if sentence_ended or paused or too_long:
                groups.append(current)
                current = []
        current.append(word)
    if current:
        groups.append(current)
    return [
        {
            "start": group[0]["start"],
            "end": group[-1]["end"],
            "text": " ".join(word["word"] for word in group),
            "words": [
                {"word": word["word"], "start": word["start"], "end": word["end"]} for word in group
            ],
        }
        for group in groups
    ]


def detected_language(words: Iterable[Mapping[str, Any]]) -> str | None:
    """Most common language the service reported for the words, as an ISO code."""
    counts = Counter(
        str(word["language_code"]).split("-")[0].lower()
        for word in words
        if word.get("language_code")
    )
    return counts.most_common(1)[0][0] if counts else None


def build_response(
    *,
    model: str,
    requested_at: datetime,
    interaction_id: str | None,
    audio_filepath: str,
    duration: float,
    language: str | None,
    language_code: str | None,
    vocabulary_terms: int | None,
    vocabulary_sha256: str | None,
    usage: Mapping[str, Any] | None,
    untimed_words: int,
    words: list[dict[str, Any]],
) -> dict[str, Any]:
    """The stored form of one answer: every timed word as the service gave it, and the request."""
    response: dict[str, Any] = {
        "format": RESPONSE_FORMAT,
        "backend": "gemini-transcribe",
        "model": model,
        "requested_at": requested_at.isoformat(timespec="seconds"),
        "interaction_id": interaction_id,
        "audio_filepath": audio_filepath,
        "duration": round(duration, 3),
        "language": language,
        "language_code": language_code,
        "mode": "verbatim",
        "timestamp_granularities": ["word"],
        "vocabulary_terms": vocabulary_terms,
        "vocabulary_sha256": vocabulary_sha256,
        "usage": dict(usage) if usage else None,
        "untimed_words": untimed_words,
        "words": [
            {
                k: v
                for k, v in w.items()
                if k in ("word", "start", "end", "language_code") and v is not None
            }
            for w in words
        ],
    }
    return response


def dump(data: Any) -> bytes:
    """The bytes every stored file is written as, so its SHA-256 is stable."""
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_json(path: Path, data: Any) -> str:
    """Write atomically; return the file's SHA-256."""
    raw = dump(data)
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(path, raw.decode("utf-8"), encoding="utf-8")
    return hashlib.sha256(raw).hexdigest()


def read_response(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("format") != RESPONSE_FORMAT:
        raise ResponseError(f"{path}: not a {RESPONSE_FORMAT} file")
    return data


def _stamp(value: str) -> str:
    return value.replace(":", "").replace("-", "").replace("+0000", "Z").replace("+00:00", "Z")


def now_stamp() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")


def move_to_previous(folder: Path, names: Iterable[str], stamp: str) -> None:
    """Move the named files to ``previous/``; nothing moves when a kept file is in the way."""
    previous = folder / PREVIOUS_DIR
    moves = [
        (folder / name, previous / f"{Path(name).stem}-{stamp}.json")
        for name in names
        if (folder / name).exists()
    ]
    for _, target in moves:
        if target.exists():
            raise ResponseError(f"{target} exists; not replacing a kept file")
    if moves:
        previous.mkdir(exist_ok=True)
    for source, target in moves:
        source.rename(target)


def keep_previous(folder: Path) -> None:
    """Move an existing answer, transcript and review to ``previous/`` before a new answer is stored.

    A recording joined from pieces has a transcript and no answer of its own;
    it is kept the same way.
    """
    response = folder / RESPONSE_FILE
    stamp = _stamp(read_response(response)["requested_at"]) if response.exists() else now_stamp()
    move_to_previous(folder, (RESPONSE_FILE, TRANSCRIPT_FILE, REVIEW_FILE), stamp)


def store_response(folder: Path, response: Mapping[str, Any], name: str = RESPONSE_FILE) -> str:
    """Store a new answer, never over an existing one; return its SHA-256."""
    path = folder / name
    if path.exists():
        raise ResponseError(f"{path} exists; answers are never overwritten")
    return write_json(path, response)


def transcript_from_response(response: Mapping[str, Any], *, sha256: str | None) -> dict[str, Any]:
    """The transcript built from one answer.

    ``sha256`` is the stored file's hash, recorded as the derivation's first
    step; ``None`` for an answer that is only an input to another step (a
    stretch sent again).
    """
    if response.get("format") != RESPONSE_FORMAT:
        raise ResponseError(f"not a {RESPONSE_FORMAT} answer")
    words = [dict(w) for w in response["words"]]
    segments, text, total = normalize_segments(
        build_segments(words),
        # The service reports no word or segment scores.
        confidence_field="confidence",
    )
    params: dict[str, Any] = {
        "language": response.get("language") or detected_language(words),
        "language_code": response.get("language_code"),
        "mode": response.get("mode"),
        "timestamp_granularities": response.get("timestamp_granularities"),
        "segment_pause_seconds": SEGMENT_PAUSE_SECONDS,
        "segment_max_seconds": SEGMENT_MAX_SECONDS,
        "usage": response.get("usage"),
        "vocabulary_terms": response.get("vocabulary_terms"),
        "vocabulary_sha256": response.get("vocabulary_sha256"),
    }
    meta: dict[str, Any] = {
        "backend": response["backend"],
        "model": response["model"],
        "audio_filepath": response["audio_filepath"],
        "duration": response["duration"],
        "num_segments": len(segments),
        "num_words": total,
        "transcript_text": text,
        "generation_params": {k: v for k, v in params.items() if v is not None},
    }
    if sha256 is not None:
        meta["derivation"] = {
            "version": DERIVATION_VERSION,
            "steps": [{"step": "response", "file": RESPONSE_FILE, "sha256": sha256}],
        }
    return {"meta": meta, "segments": segments}
