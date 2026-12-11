#!/usr/bin/env python3
"""Gemini Transcribe CLI that writes per-hash transcript artifacts.

Unlike the other backends this one runs no model locally: it uploads each
staged recording to the Gemini API, which returns the words with their
timings, and builds segments from those words. The API key is read from
``GEMINI_API_KEY``.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import time
import wave
from collections import Counter
from collections.abc import Iterable
from dataclasses import replace
from pathlib import Path
from typing import Any

from besedy.core.paths import (
    require_valid_hash_stem,
    resolve_project_path,
    resolve_transcripts_root,
    validate_mono_wav_16k,
)
from besedy.lib.data.atomic_io import atomic_write_text
from besedy.lib.data.transcript_conversion import normalize_segments
from besedy.lib.workflow.config import select_transcription_workflow
from besedy.lib.workflow.gemini_vocabulary import load_vocabulary, vocabulary_fingerprint
from besedy.lib.workflow.language import (
    gemini_language_code,
    resolve_inference_language,
    resolve_language_setting,
)
from besedy.lib.workflow.paths import sanitize_model_identifier

WORKFLOW_ID = "gemini-transcribe"
API_KEY_ENV = "GEMINI_API_KEY"

# The service returns words only. A segment ends after sentence punctuation,
# before a pause, or when it would grow past the maximum length.
SENTENCE_END = (".", "?", "!", "…")
SEGMENT_PAUSE_SECONDS = 1.0
SEGMENT_MAX_SECONDS = 30.0

# One HTTP request (an upload chunk, a status poll) may take this long.
HTTP_TIMEOUT_MS = 20 * 60 * 1000
POLL_SECONDS = 15.0
# For one recording, upload included. A 3.5 hour recording took under a
# minute; an hour means it is stuck.
TRANSCRIBE_TIMEOUT_SECONDS = 60 * 60.0


class GeminiTranscribeError(RuntimeError):
    """The service did not return a usable transcript."""


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Transcribe staged audio with Gemini Transcribe and persist JSON payloads.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "--audio",
        type=Path,
        nargs="+",
        required=True,
        help="One or more staged WAV paths (filename stem should be the SHA256 hash).",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=None,
        help="Root directory for transcripts; defaults to <repo>/transcripts/gemini-transcribe.",
    )
    parser.add_argument(
        "--model",
        default=None,
        help="Gemini transcription model ID (e.g., gemini-transcribe-1).",
    )
    parser.add_argument(
        "--language",
        default=None,
        help=(
            "ISO 639 language code. Use 'auto' for language detection; "
            "defaults to the configured workflow language."
        ),
    )
    parser.add_argument(
        "--vocabulary-file",
        type=Path,
        default=None,
        help="Text file of terms to bias recognition towards, one per line.",
    )
    return parser.parse_args()


def resolve_bundle_root(output_dir: Path | None, model_name: str, *, language: str) -> Path:
    base_config = select_transcription_workflow(WORKFLOW_ID)
    workflow_config = replace(
        base_config,
        model_name=model_name,
        vad_model=None,
        align_model=None,
        language=language,
    )
    component = workflow_config.output_component(sanitize_model_identifier)

    if output_dir is not None:
        workflow_root = resolve_project_path(output_dir)
    else:
        workflow_root = resolve_transcripts_root(None) / base_config.workflow_label

    target_root = workflow_root / component
    target_root.mkdir(parents=True, exist_ok=True)
    return target_root


def ensure_audio_files(paths: list[Path]) -> list[Path]:
    resolved: list[Path] = []
    for audio_path in paths:
        candidate = audio_path.expanduser().resolve()
        if not candidate.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_path}")
        resolved.append(candidate)
    return resolved


def check_staged_audio(paths: list[Path]) -> None:
    """Reject a file this run could not publish, before any of them is billed."""
    for audio_path in paths:
        require_valid_hash_stem(audio_path)
        try:
            with wave.open(str(audio_path), "rb") as handle:
                validate_mono_wav_16k(audio_path, handle.getframerate(), handle.getnchannels())
        except (wave.Error, EOFError) as exc:
            raise GeminiTranscribeError(f"{audio_path}: not a readable PCM WAV: {exc}") from exc


def wav_duration_seconds(path: Path) -> float:
    """Duration of a staged WAV, from its header (the image has no ffprobe)."""
    with wave.open(str(path), "rb") as handle:
        return handle.getnframes() / handle.getframerate()


def _offset_seconds(value: Any) -> float | None:
    """Offsets arrive as strings such as ``"12.340s"``."""
    if value is None or value == "":
        return None
    return float(str(value).removesuffix("s"))


def extract_words(interaction: Any) -> list[dict[str, Any]]:
    """Collect the timed words from an interaction's ``word_info`` annotations."""
    words: list[dict[str, Any]] = []
    untimed = 0
    for step in getattr(interaction, "steps", None) or []:
        for content in getattr(step, "content", None) or []:
            for annotation in getattr(content, "annotations", None) or []:
                if getattr(annotation, "type", None) != "word_info":
                    continue
                start = _offset_seconds(getattr(annotation, "start_offset", None))
                end = _offset_seconds(getattr(annotation, "end_offset", None))
                text = (getattr(annotation, "text", None) or "").strip()
                if not text:
                    continue
                if start is None or end is None:
                    untimed += 1
                    continue
                words.append(
                    {
                        "word": text,
                        "start": start,
                        "end": end,
                        "language_code": getattr(annotation, "language_code", None),
                    }
                )
    if untimed:
        logging.warning("Left out %d word(s) the service returned without timings", untimed)
    return words


def build_segments(words: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group timed words into segments."""
    groups: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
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


def detected_language(words: Iterable[dict[str, Any]]) -> str | None:
    """Most common language the service reported for the words, as an ISO code."""
    counts = Counter(
        str(word["language_code"]).split("-")[0].lower()
        for word in words
        if word.get("language_code")
    )
    return counts.most_common(1)[0][0] if counts else None


def build_payload(
    audio_path: Path,
    *,
    model_name: str,
    language: str | None,
    language_code: str | None,
    words: list[dict[str, Any]],
    usage: Any,
    vocabulary: list[str] | None = None,
) -> dict[str, Any]:
    segments, transcript_text, total_words = normalize_segments(
        build_segments(words),
        # The service reports no word or segment scores.
        confidence_field="confidence",
    )
    generation_params: dict[str, Any] = {
        "language": language or detected_language(words),
        "language_code": language_code,
        "mode": "verbatim",
        "timestamp_granularities": ["word"],
        "segment_pause_seconds": SEGMENT_PAUSE_SECONDS,
        "segment_max_seconds": SEGMENT_MAX_SECONDS,
        "usage": usage,
    }
    if vocabulary:
        generation_params["vocabulary_terms"] = len(vocabulary)
        generation_params["vocabulary_sha256"] = vocabulary_fingerprint(vocabulary)
    return {
        "meta": {
            "backend": WORKFLOW_ID,
            "model": model_name,
            "audio_filepath": str(audio_path),
            "duration": round(wav_duration_seconds(audio_path), 3),
            "num_segments": len(segments),
            "num_words": total_words,
            "transcript_text": transcript_text,
            "generation_params": {k: v for k, v in generation_params.items() if v is not None},
        },
        "segments": segments,
    }


def create_client() -> Any:
    if not os.getenv(API_KEY_ENV):
        raise GeminiTranscribeError(f"{API_KEY_ENV} is not set")
    from google import genai  # only the gemini-transcribe image ships the SDK

    return genai.Client(http_options={"api_version": "v1beta", "timeout": HTTP_TIMEOUT_MS})


def transcribe_file(
    client: Any,
    audio_path: Path,
    *,
    model_name: str,
    language_code: str | None,
    vocabulary: list[str] | None = None,
) -> Any:
    """Upload one recording, wait for its transcript and return the interaction."""
    transcription_config: dict[str, Any] = {
        "mode": {"type": "verbatim", "timestamp_granularities": ["word"]},
    }
    if language_code:
        transcription_config["language_codes"] = [language_code]
    if vocabulary:
        transcription_config["custom_vocabulary"] = vocabulary

    deadline = time.monotonic() + TRANSCRIBE_TIMEOUT_SECONDS
    uploaded = client.files.upload(file=str(audio_path))
    try:
        while (state := getattr(getattr(uploaded, "state", None), "name", "")) == "PROCESSING":
            if time.monotonic() > deadline:
                raise GeminiTranscribeError(
                    f"{audio_path.name}: the upload was still being processed after "
                    f"{TRANSCRIBE_TIMEOUT_SECONDS:.0f} s"
                )
            time.sleep(POLL_SECONDS)
            uploaded = client.files.get(name=uploaded.name)
        if state == "FAILED":
            raise GeminiTranscribeError(
                f"{audio_path.name}: the service could not process the upload: "
                f"{getattr(uploaded, 'error', None)}"
            )
        interaction = client.interactions.create(
            model=model_name,
            input=[{"type": "audio", "uri": uploaded.uri, "mime_type": uploaded.mime_type}],
            generation_config={"transcription_config": transcription_config},
            background=True,
        )
        while interaction.status in ("queued", "in_progress"):
            if time.monotonic() > deadline:
                try:
                    client.interactions.cancel(id=interaction.id)
                except Exception as exc:  # report the timeout, not the failed cancel
                    logging.warning("Could not cancel interaction %s: %s", interaction.id, exc)
                raise GeminiTranscribeError(
                    f"{audio_path.name}: no result after {TRANSCRIBE_TIMEOUT_SECONDS:.0f} s "
                    f"(interaction {interaction.id})"
                )
            time.sleep(POLL_SECONDS)
            interaction = client.interactions.get(interaction.id)
    finally:
        try:
            client.files.delete(name=uploaded.name)
        except Exception as exc:  # the upload expires by itself; keep the real outcome
            logging.warning("Could not delete uploaded file %s: %s", uploaded.name, exc)

    if interaction.status != "completed":
        raise GeminiTranscribeError(
            f"{audio_path.name}: interaction {interaction.id} ended as {interaction.status}"
        )
    return interaction


def _usage_dict(interaction: Any) -> dict[str, Any] | None:
    usage = getattr(interaction, "usage", None)
    if usage is None:
        return None
    return {
        key: value
        for key in ("total_input_tokens", "total_output_tokens", "total_tokens")
        if (value := getattr(usage, key, None)) is not None
    }


def main() -> int:
    args = parse_args()
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", force=True
    )

    audio_files = ensure_audio_files(args.audio)
    check_staged_audio(audio_files)
    default_config = select_transcription_workflow(
        WORKFLOW_ID,
        model_name=args.model,
        language=args.language,
    )
    model_name = args.model or default_config.model_name
    language_setting = resolve_language_setting(args.language, default_config.language)
    language = resolve_inference_language(language_setting)
    language_code = gemini_language_code(language)
    vocabulary = load_vocabulary(args.vocabulary_file) if args.vocabulary_file else None

    bundle_root = resolve_bundle_root(args.output_dir, model_name, language=language_setting)
    client = create_client()

    for audio_path in audio_files:
        hash_component = require_valid_hash_stem(audio_path)
        logging.info("Transcribing %s with %s", audio_path, model_name)
        interaction = transcribe_file(
            client,
            audio_path,
            model_name=model_name,
            language_code=language_code,
            vocabulary=vocabulary,
        )
        words = extract_words(interaction)
        if not words and (getattr(interaction, "output_text", None) or "").strip():
            raise GeminiTranscribeError(
                f"{audio_path.name}: the service returned text without word timings"
            )
        payload = build_payload(
            audio_path,
            model_name=model_name,
            language=language,
            language_code=language_code,
            words=words,
            usage=_usage_dict(interaction),
            vocabulary=vocabulary,
        )

        target_dir = bundle_root / hash_component
        target_dir.mkdir(parents=True, exist_ok=True)
        target_path = target_dir / "transcript.json"
        serialized = json.dumps(payload, ensure_ascii=False, indent=2)
        atomic_write_text(target_path, serialized, encoding="utf-8")
        logging.info(
            "Completed %s -> %s (%d segments)",
            audio_path.name,
            target_path,
            len(payload["segments"]),
        )

    logging.info("Processed %d file(s) into %s", len(audio_files), bundle_root)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
