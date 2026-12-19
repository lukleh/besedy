"""Find the stretches of a Gemini transcript that need a second look.

A second transcript of the same recording from another backend serves as a
ruler: where it has speech and Gemini has none, Gemini left something out.
Its text never goes into the Gemini transcript.
"""

from __future__ import annotations

import bisect
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

HOLE_SECONDS = 20.0  # a pause this long where the ruler has speech is a hole
HOLE_RULER_WORDS_PER_SECOND = 0.7
PAUSE_SECONDS = 45.0  # a pause this long where the ruler is quiet too: a break, reported only
REQUEST_MARGIN_SECONDS = 20  # audio sent on each side of a hole, so the joins can be checked
THIN_WINDOW_SECONDS = 300.0
THIN_RATIO = 0.6
THIN_MIN_RULER_WORDS = 100
BURST_WORDS = 40  # this many words stamped within BURST_SECONDS: the service looped
BURST_SECONDS = 3.0
REPEAT_WORDS = 25  # a run of this many words repeating a run shortly before it
REPEAT_LOOKBACK_WORDS = 4000
SQUEEZE_WORDS = 12  # this many words stamped within a second, then a long pause
SQUEEZE_PAUSE_SECONDS = 5.0


@dataclass(frozen=True)
class Finding:
    """One stretch to look at; ``request`` is the (start, length) to send again, if any."""

    kind: str  # hole | tail | pause | thin | burst | repeat | squeeze
    start: float
    end: float
    detail: str
    request: tuple[int, int] | None = None


def transcript_words(transcript: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The transcript's words in order of their start."""
    words = [w for s in transcript.get("segments") or [] for w in s.get("words") or []]
    return sorted(words, key=lambda w: float(w["start"]))


def word_starts(transcript: Mapping[str, Any]) -> list[float]:
    return [float(w["start"]) for w in transcript_words(transcript)]


def clock(seconds: float) -> str:
    t = int(seconds)
    return f"{t // 3600}:{t % 3600 // 60:02d}:{t % 60:02d}"


def _ruler_count(ruler: Sequence[float], start: float, end: float) -> int:
    return max(0, bisect.bisect_left(ruler, end) - bisect.bisect_right(ruler, start))


def find_gaps(
    words: Sequence[Mapping[str, Any]], ruler: Sequence[float], duration: float
) -> list[Finding]:
    """Holes (speech left out) and long pauses (the ruler is quiet too).

    The edges count: before the first word and after the last one.
    """
    if not words:
        return [Finding("hole", 0.0, duration, "no words at all", (0, int(duration) + 1))]
    found: list[Finding] = []
    first = float(words[0]["start"])
    edges = [(0.0, first)]
    edges += [(float(a["end"]), float(b["start"])) for a, b in zip(words, words[1:], strict=False)]
    edges.append((float(words[-1]["end"]), duration))
    last = len(edges) - 1
    for k, (a, b) in enumerate(edges):
        length = b - a
        if length < HOLE_SECONDS:
            continue
        spoken = _ruler_count(ruler, a + 2, b - 2)
        if spoken >= HOLE_RULER_WORDS_PER_SECOND * length:
            kind = "tail" if k == last else "hole"
            start = max(0, int(a) - REQUEST_MARGIN_SECONDS)
            end = min(int(duration) + 1, int(b) + REQUEST_MARGIN_SECONDS + 1)
            detail = f"{length:.0f} s without words; the ruler has {spoken} words there"
            if k == 0:
                # fill puts words between two words the transcript has; none stands before this
                found.append(Finding(kind, a, b, detail + "; before the first word, not fillable"))
            else:
                found.append(Finding(kind, a, b, detail, (start, end - start)))
        elif length >= PAUSE_SECONDS:
            detail = f"{length:.0f} s without words; the ruler has {spoken} words there"
            found.append(Finding("pause", a, b, detail))
    return found


def find_thin(
    words: Sequence[Mapping[str, Any]], ruler: Sequence[float], duration: float
) -> list[Finding]:
    """Windows where Gemini has far fewer words than the ruler."""
    starts = [float(w["start"]) for w in words]
    found: list[Finding] = []
    t = 0.0
    while t < duration:
        end = min(t + THIN_WINDOW_SECONDS, duration)
        theirs = _ruler_count(ruler, t, end)
        ours = _ruler_count(starts, t, end)
        if theirs >= THIN_MIN_RULER_WORDS and ours < THIN_RATIO * theirs:
            detail = f"{ours} words against the ruler's {theirs}"
            found.append(Finding("thin", t, end, detail, (int(t), int(end - t) + 1)))
        t = end
    return found


def find_bursts(words: Sequence[Mapping[str, Any]]) -> list[Finding]:
    """Many words stamped within a few seconds: the service's loop signature."""
    found: list[Finding] = []
    j = 0
    for i, w in enumerate(words):
        while float(w["start"]) - float(words[j]["start"]) > BURST_SECONDS:
            j += 1
        if i - j + 1 >= BURST_WORDS:
            start = float(words[j]["start"])
            if not found or start > found[-1].end:
                found.append(Finding("burst", start, float(w["start"]), f"{i - j + 1}+ words"))
            else:
                last = found[-1]
                found[-1] = Finding("burst", last.start, float(w["start"]), last.detail)
    return found


def find_repeats(words: Sequence[Mapping[str, Any]]) -> list[Finding]:
    """A run of words written again right after itself, word for word."""
    tokens = [str(w["word"]) for w in words]
    seen: dict[tuple[str, ...], int] = {}
    found: list[Finding] = []
    i = 0
    while i + REPEAT_WORDS <= len(tokens):
        key = tuple(tokens[i : i + REPEAT_WORDS])
        earlier = seen.get(key)
        if earlier is not None and REPEAT_WORDS <= i - earlier < REPEAT_LOOKBACK_WORDS:
            n = REPEAT_WORDS
            while i + n < len(tokens) and tokens[i + n] == tokens[earlier + n]:
                n += 1
            detail = f"{n} words repeating those at {clock(float(words[earlier]['start']))}"
            found.append(
                Finding("repeat", float(words[i]["start"]), float(words[i + n - 1]["end"]), detail)
            )
            i += n
            continue
        seen[key] = i
        i += 1
    return found


def find_squeezes(words: Sequence[Mapping[str, Any]]) -> list[Finding]:
    """Words crammed into a second, then a long pause: usually timing only."""
    spans: list[list[float]] = []
    i = 0
    n = SQUEEZE_WORDS
    while i < len(words) - n:
        if float(words[i + n - 1]["start"]) - float(words[i]["start"]) < 1.0:
            j = i + n - 1
            while (
                j + 1 < len(words) and float(words[j + 1]["start"]) - float(words[j]["start"]) < 0.3
            ):
                j += 1
            pause_end = (
                float(words[j + 1]["start"]) if j + 1 < len(words) else float(words[j]["end"])
            )
            if pause_end - float(words[j]["start"]) >= SQUEEZE_PAUSE_SECONDS:
                start = float(words[i]["start"])
                if not spans or start > spans[-1][1] + 30:
                    spans.append([start, pause_end])
                else:
                    spans[-1][1] = pause_end
            i = j + 1
        else:
            i += 1
    return [
        Finding(
            "squeeze",
            a,
            b,
            "words crammed together before a pause",
            (max(0, int(a) - 30), int(b - a) + 60),
        )
        for a, b in spans
    ]


def scan(transcript: Mapping[str, Any], ruler: Mapping[str, Any] | None) -> list[Finding]:
    """Every finding, in order of time."""
    words = transcript_words(transcript)
    meta = transcript.get("meta") or {}
    duration = float(meta.get("duration") or (words[-1]["end"] if words else 0.0))
    found = find_bursts(words) + find_repeats(words) + find_squeezes(words)
    if ruler is not None:
        starts = word_starts(ruler)
        found += find_gaps(words, starts, duration) + find_thin(words, starts, duration)
    else:
        found += [f for f in find_gaps(words, [], duration) if f.kind == "pause"]
    return sorted(found, key=lambda f: (f.start, f.kind))
