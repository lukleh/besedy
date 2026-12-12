"""Segments of a gemini-transcribe transcript, built from its timed words.

The service returns words only. A segment ends after sentence punctuation,
before a pause, or when it would grow past the maximum length. The workflow
builds its transcripts with this, and so does finishing a transcript
(``besedy/lib/gemini_finish``) when it inserts or joins words.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

SENTENCE_END = (".", "?", "!", "…")
SEGMENT_PAUSE_SECONDS = 1.0
SEGMENT_MAX_SECONDS = 30.0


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
