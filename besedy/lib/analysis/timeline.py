"""Timed transcript segments shared by the text and subtitle exports."""

from __future__ import annotations

from dataclasses import dataclass

from besedy.lib.analysis.base import TimeSpanMixin


@dataclass(frozen=True)
class Segment(TimeSpanMixin):
    """Transcript segment with timing metadata."""

    start: float
    end: float
    text: str
    source: str
    index: int


def extract_segments(transcript: dict, source: str) -> list[Segment]:
    """Convert transcript JSON into Segment objects."""

    segments: list[Segment] = []
    for idx, seg in enumerate(transcript.get("segments", []) or []):
        text = str(seg.get("text", "")).strip()
        if not text:
            continue
        try:
            start = float(seg.get("start", 0.0))
            end = float(seg.get("end", 0.0))
        except (TypeError, ValueError):
            continue
        segments.append(Segment(start=start, end=end, text=text, source=source, index=idx))
    return segments


__all__ = [
    "Segment",
    "extract_segments",
]
