#!/usr/bin/env python3
"""Gemini Transcribe CLI that writes per-hash transcript artifacts.

Unlike the other backends this one runs no model locally: it uploads each
staged recording to the Gemini API, which returns the words with their
timings. The answer is stored first, as ``response.json``, written once and
never changed; ``transcript.json`` is then built from it. See
``besedy/lib/workflow/gemini_transcript.py``. The API key is read from
``GEMINI_API_KEY``.
"""

from __future__ import annotations

import argparse
import logging
import os
import time
import wave
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from besedy.core.paths import (
    require_valid_hash_stem,
    resolve_project_path,
    resolve_transcripts_root,
    validate_mono_wav_16k,
)
from besedy.lib.data.atomic_io import atomic_write_text
from besedy.lib.workflow import gemini_transcript as gt
from besedy.lib.workflow.common import WORKER_EXIT_ROWS_SKIPPED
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

# One HTTP request (an upload chunk, a status poll) may take this long.
HTTP_TIMEOUT_MS = 20 * 60 * 1000
POLL_SECONDS = 15.0
# For one recording, upload included. A 3.5 hour recording took under a
# minute; an hour means it is stuck.
TRANSCRIBE_TIMEOUT_SECONDS = 60 * 60.0

# Codes in a failed interaction's ``errors`` that concern the key, the quota or
# the balance, not the recording. A background interaction reports them there
# instead of as an HTTP error, under either the gRPC or the API's own name.
ACCOUNT_ERROR_CODES = frozenset(
    {
        "authentication",
        "failed_precondition",  # billing is disabled
        "payment_required",
        "permission_denied",
        "quota_exceeded",
        "rate_limit_exceeded",
        "resource_exhausted",
        "too_many_requests",
        "unauthenticated",
    }
)


class GeminiTranscribeError(RuntimeError):
    """The service did not return a usable transcript of one recording."""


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


def extract_words(interaction: Any) -> tuple[list[dict[str, Any]], int]:
    """The timed words of an interaction's ``word_info`` annotations, and how many lacked timings."""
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
    return words, untimed


def build_response(
    audio_path: Path,
    *,
    model_name: str,
    requested_at: datetime,
    interaction: Any,
    language: str | None,
    language_code: str | None,
    vocabulary: list[str] | None = None,
) -> dict[str, Any]:
    """The stored form of the service's answer for one recording."""
    words, untimed = extract_words(interaction)
    if not words and (getattr(interaction, "output_text", None) or "").strip():
        raise GeminiTranscribeError(
            f"{audio_path.name}: the service returned text without word timings"
        )
    return gt.build_response(
        model=model_name,
        requested_at=requested_at,
        interaction_id=getattr(interaction, "id", None),
        audio_filepath=str(audio_path),
        duration=wav_duration_seconds(audio_path),
        language=language,
        language_code=language_code,
        vocabulary_terms=len(vocabulary) if vocabulary else None,
        vocabulary_sha256=vocabulary_fingerprint(vocabulary) if vocabulary else None,
        usage=_usage_dict(interaction),
        untimed_words=untimed,
        words=words,
    )


def _publish(path: Path, payload: dict[str, Any]) -> None:
    """Write the transcript atomically, in the same bytes as every Gemini file."""
    atomic_write_text(path, gt.dump(payload).decode("utf-8"), encoding="utf-8")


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
        errors = interaction.errors or []
        message = f"{audio_path.name}: interaction {interaction.id} ended as {interaction.status}"
        message += "".join(f"; {error.code}: {error.message}" for error in errors)
        if interaction.status == "budget_exceeded" or any(
            (error.code or "").lower() in ACCOUNT_ERROR_CODES for error in errors
        ):
            raise RuntimeError(message)  # every other recording would fail the same way
        raise GeminiTranscribeError(message)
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
    client = None  # made for the first recording that is sent: rebuilding needs no key
    failed: list[str] = []

    for audio_path in audio_files:
        hash_component = require_valid_hash_stem(audio_path)
        target_dir = bundle_root / hash_component
        stored = target_dir / gt.RESPONSE_FILE
        if stored.exists() and not (target_dir / gt.TRANSCRIPT_FILE).exists():
            # an answer paid for whose transcript was never written: build it, do not ask again
            digest = gt.sha256_of(stored)
            payload = gt.transcript_from_response(gt.read_response(stored), sha256=digest)
            _publish(target_dir / gt.TRANSCRIPT_FILE, payload)
            logging.info("Built %s from its stored answer", target_dir / gt.TRANSCRIPT_FILE)
            continue
        logging.info("Transcribing %s with %s", audio_path, model_name)
        if client is None:
            client = create_client()
        requested_at = datetime.now(UTC)
        try:
            interaction = transcribe_file(
                client,
                audio_path,
                model_name=model_name,
                language_code=language_code,
                vocabulary=vocabulary,
            )
            response = build_response(
                audio_path,
                model_name=model_name,
                requested_at=requested_at,
                interaction=interaction,
                language=language,
                language_code=language_code,
                vocabulary=vocabulary,
            )
        except GeminiTranscribeError as exc:
            # Only this recording failed. Any other error (key, quota, balance,
            # network) would meet every recording, so it stops the run.
            logging.error("Skipped: %s", exc)
            failed.append(hash_component)
            continue
        target_dir.mkdir(parents=True, exist_ok=True)
        # the answer is paid for: keep any earlier one, store the new one first
        gt.keep_previous(target_dir)
        digest = gt.store_response(target_dir, response)
        payload = gt.transcript_from_response(response, sha256=digest)
        target_path = target_dir / gt.TRANSCRIPT_FILE
        _publish(target_path, payload)
        logging.info(
            "Completed %s -> %s (%d segments)",
            audio_path.name,
            target_path,
            len(payload["segments"]),
        )

    logging.info("Processed %d file(s) into %s", len(audio_files) - len(failed), bundle_root)
    if failed:
        logging.error("Not transcribed: %s", ", ".join(failed))
        return WORKER_EXIT_ROWS_SKIPPED
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
