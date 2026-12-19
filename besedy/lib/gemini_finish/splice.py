"""Put the words of separately transcribed stretches into a Gemini transcript.

``fill_gap`` inserts a stretch's words into the hole the whole-recording run
left; the words before and after the hole stay as they were. ``replace_range``
swaps a thin stretch (a few scattered words where there was much more speech)
for the stretch's own words, between two words both texts share. ``stitch`` joins
the pieces of a recording the service could not finish in one request.
Both rebuild the segments with the workflow's own segment builder.
"""

from __future__ import annotations

import copy
import difflib
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from besedy.lib.data.transcript_conversion import normalize_segments
from besedy.lib.workflow.gemini_transcript import build_segments

MIN_HOLE_SECONDS = 20.0
JOIN_TOLERANCE_SECONDS = 0.6  # a replacement's join stands in the clip within this much
SEAM_RATIO = 0.75
MIN_WORDS_PER_SECOND = (
    0.35  # fewer words than this for the hole's length: the stretch came back thin
)


class SpliceError(ValueError):
    """The stretch cannot be put in safely; the message says why."""

    def __init__(self, message: str, report: FillReport | None = None) -> None:
        super().__init__(message)
        self.report = report


def _norm(word: str) -> str:
    return re.sub(r"[^\w]", "", word.lower())


def _words(transcript: Mapping[str, Any], offset: float = 0.0) -> list[dict[str, Any]]:
    return [
        {
            "word": w["word"],
            "start": round(float(w["start"]) + offset, 3),
            "end": round(float(w["end"]) + offset, 3),
        }
        for s in transcript.get("segments") or []
        for w in s.get("words") or []
    ]


def _rebuild(transcript: dict[str, Any], words: list[dict[str, Any]]) -> None:
    segments, text, total = normalize_segments(build_segments(words), confidence_field="confidence")
    if total != len(words):
        raise SpliceError(f"{len(words)} words in, {total} out")
    meta = transcript["meta"]
    meta["num_segments"], meta["num_words"], meta["transcript_text"] = len(segments), total, text
    transcript["segments"] = segments


@dataclass
class FillReport:
    hole_start: float
    hole_end: float
    inserted: int
    longest_pause_left: float | None
    seam_before: tuple[float, int, int]  # agreement ratio, transcript words, clip words
    seam_after: tuple[float, int, int]
    words_before: list[str] = field(default_factory=list)
    words_after: list[str] = field(default_factory=list)
    seams_agree: bool = False
    total_words: int = 0

    def lines(self) -> list[str]:
        gap = self.hole_end - self.hole_start
        pause = "-" if self.longest_pause_left is None else f"{self.longest_pause_left:.1f} s"
        b, a = self.seam_before, self.seam_after
        return [
            f"hole {self.hole_start:.1f}-{self.hole_end:.1f} s ({gap:.0f} s) | words to insert "
            f"{self.inserted} | longest pause left {pause} | seam before {b[0]:.2f} "
            f"({b[1]}/{b[2]} words), after {a[0]:.2f} ({a[1]}/{a[2]})",
            "   before: " + " ".join(self.words_before),
            "   after:  " + " ".join(self.words_after),
            f"   seams {'agree' if self.seams_agree else 'DISAGREE'}; words then {self.total_words}",
        ]


def _hole(fw: Sequence[Mapping[str, Any]], offset: float, clip_end: float) -> tuple[float, int]:
    """The longest pause between two of the words inside the clip: (length, index of its first word)."""
    candidates = [
        (fw[k + 1]["start"] - fw[k]["end"], k)
        for k in range(len(fw) - 1)
        if fw[k]["end"] >= offset and fw[k + 1]["start"] <= clip_end
    ]
    if not candidates:
        raise SpliceError("no pause of the transcript lies inside the clip")
    gap, i = max(candidates)
    if gap < MIN_HOLE_SECONDS:
        raise SpliceError(f"the longest pause inside the clip is only {gap:.1f} s")
    return gap, i


def find_hole(
    full: Mapping[str, Any], offset: float, clip_end: float, *, tail: bool = False
) -> tuple[float, float]:
    """The hole a clip of ``offset``..``clip_end`` would fill, before the clip is asked for."""
    if "vad_segments" in full:
        raise SpliceError(
            "the transcript is already cut into regions; fills come before the review"
        )
    if offset >= clip_end:
        raise SpliceError("the stretch starts at or after the end of the recording")
    fw = _words(full)
    if tail:
        fw.append({"word": "", "start": clip_end, "end": clip_end})
    _, i = _hole(fw, offset, clip_end)
    return fw[i]["end"], fw[i + 1]["start"]


def fill_gap(
    full: Mapping[str, Any],
    clip: Mapping[str, Any],
    offset: float,
    *,
    tail: bool = False,
    drop_lead: int = 0,
    drop_tail: int = 0,
    seam_checked: bool = False,
) -> tuple[dict[str, Any], FillReport]:
    """The transcript with the clip's words put into the longest pause inside the clip.

    ``offset`` is where the clip starts in the recording. ``tail`` treats the end
    of the clip as the end of the recording (a hole at the very end).
    ``drop_lead`` / ``drop_tail`` leave out that many words the transcript
    already has right before / after the hole. ``seam_checked`` accepts joins a
    person has looked at. Raises :class:`SpliceError` when the joins disagree or
    the stretch came back thin.
    """
    if "vad_segments" in full:
        raise SpliceError(
            "the transcript is already cut into regions; fills come before the review"
        )
    if drop_lead < 0 or drop_tail < 0:
        raise SpliceError("words to drop cannot be fewer than none")
    fw = _words(full)
    cw = _words(clip, offset)
    clip_end = offset + float(clip["meta"]["duration"])
    if tail:
        fw.append({"word": "", "start": clip_end, "end": clip_end})
    gap, i = _hole(fw, offset, clip_end)
    j = i + 1
    a, b = fw[i]["end"], fw[j]["start"]

    def agree(lo: float, hi: float) -> tuple[float, int, int]:
        f = [_norm(w["word"]) for w in fw if lo <= w["start"] < hi]
        c = [_norm(w["word"]) for w in cw if lo <= w["start"] < hi]
        return difflib.SequenceMatcher(None, f, c, autojunk=False).ratio(), len(f), len(c)

    before, after = agree(offset + 2, a), agree(b, clip_end - 2)
    ins = [w for w in cw if w["start"] >= a - 0.05 and w["end"] <= b + 0.05]
    # the transcript's last word before the hole, or its first after, heard again by the clip
    while ins and _norm(ins[0]["word"]) == _norm(fw[i]["word"]) and ins[0]["start"] < a + 0.3:
        ins.pop(0)
    while ins and _norm(ins[-1]["word"]) == _norm(fw[j]["word"]) and ins[-1]["end"] > b - 0.3:
        ins.pop()
    ins = ins[drop_lead : max(len(ins) - drop_tail, 0)]

    def same_word(w: Mapping[str, Any]) -> bool:
        return any(
            _norm(c["word"]) == _norm(w["word"]) and abs(c["start"] - w["start"]) < 0.6 for c in cw
        )

    def near(ws: Sequence[Mapping[str, Any]]) -> bool:
        return sum(same_word(w) for w in ws) >= 4

    # few words next to the hole make a ratio say little: then the neighbouring
    # word itself, or most of the six next to the hole, must stand in the clip
    ok_before = (
        before[0] >= SEAM_RATIO
        or (before[1] < 10 and same_word(fw[i]))
        or near(fw[max(i - 5, 0) : i + 1])
    )
    ok_after = after[0] >= SEAM_RATIO or (after[1] < 10 and same_word(fw[j])) or near(fw[j : j + 6])
    pauses = [ins[k + 1]["start"] - ins[k]["end"] for k in range(len(ins) - 1)]
    longest = max(pauses + [ins[0]["start"] - a, b - ins[-1]["end"]]) if ins else None
    if tail:
        fw.pop()
    words = fw[:j] + ins + fw[j:]
    report = FillReport(
        hole_start=a,
        hole_end=b,
        inserted=len(ins),
        longest_pause_left=longest,
        seam_before=before,
        seam_after=after,
        words_before=[w["word"] for w in fw[max(i - 7, 0) : i + 1]]
        + ["‖"]
        + [w["word"] for w in ins[:8]],
        words_after=[w["word"] for w in ins[-8:]] + ["‖"] + [w["word"] for w in fw[j : j + 8]],
        seams_agree=ok_before and ok_after,
        total_words=len(words),
    )
    if not (report.seams_agree or seam_checked):
        raise SpliceError(
            "the clip and the transcript disagree around the hole; look at the seams", report
        )
    if len(ins) < MIN_WORDS_PER_SECOND * gap:
        raise SpliceError(
            f"only {len(ins)} words for {gap:.0f} s: the stretch came back thin", report
        )
    if any(words[k]["start"] > words[k + 1]["start"] + 0.5 for k in range(len(words) - 1)):
        raise SpliceError("words out of order", report)
    out = copy.deepcopy(dict(full))
    _rebuild(out, words)
    return out, report


@dataclass
class ReplaceReport:
    replaced_from: float
    replaced_to: float
    removed: int
    inserted: int
    join_before: str
    join_after: str
    words_before: list[str] = field(default_factory=list)
    words_after: list[str] = field(default_factory=list)
    total_words: int = 0

    def lines(self) -> list[str]:
        span = self.replaced_to - self.replaced_from
        return [
            f"replace {self.replaced_from:.1f}-{self.replaced_to:.1f} s ({span:.0f} s) | "
            f"words out {self.removed}, in {self.inserted} | joins at "
            f"„{self.join_before}“ and „{self.join_after}“",
            "   before: " + " ".join(self.words_before),
            "   after:  " + " ".join(self.words_after),
            f"   words then {self.total_words}",
        ]


def replace_joins(
    full: Mapping[str, Any], start: float, end: float, clip_start: float, clip_end: float
) -> tuple[int, int]:
    """The transcript's words a replacement of ``start``..``end`` joins at: (before, after).

    The last word starting before ``start`` and the first starting at or after
    ``end``. Both must lie in the clip ``clip_start``..``clip_end`` (within the
    join tolerance), or the clip cannot hold them. Known before the stretch is
    asked for. Raises :class:`SpliceError`.
    """
    if "vad_segments" in full:
        raise SpliceError(
            "the transcript is already cut into regions; replacements come before the review"
        )
    if not start < end:
        raise SpliceError("the stretch to replace must start before it ends")
    fw = _words(full)
    before = [k for k, w in enumerate(fw) if w["start"] < start]
    after = [k for k, w in enumerate(fw) if w["start"] >= end]
    if not before or not after:
        raise SpliceError("the transcript needs a word before and after the stretch to join at")
    i, j = before[-1], after[0]
    for side, w in (("before", fw[i]), ("after", fw[j])):
        if not (
            clip_start - JOIN_TOLERANCE_SECONDS < w["start"] < clip_end + JOIN_TOLERANCE_SECONDS
        ):
            raise SpliceError(
                f"the join {side} the stretch („{w['word']}“ at {w['start']:.1f} s) lies "
                "outside the clip; send a longer stretch or choose other ends"
            )
    return i, j


def replace_range(
    full: Mapping[str, Any],
    clip: Mapping[str, Any],
    offset: float,
    start: float,
    end: float,
) -> tuple[dict[str, Any], ReplaceReport]:
    """The transcript with its words between ``start`` and ``end`` swapped for the clip's.

    ``offset`` is where the clip starts in the recording; ``start`` and ``end``
    are seconds in the recording and must lie inside the clip. The transcript's
    last word before ``start`` and first word after ``end`` (:func:`replace_joins`)
    must each stand in the clip as the same word within 0.6 s, the first before
    the second; the clip's words strictly between those two go in. Raises
    :class:`SpliceError` when the clip does not line up or brings no words.
    """
    clip_end = offset + float(clip["meta"]["duration"])
    if start < end and not offset < start < end < clip_end:
        raise SpliceError("the stretch to replace must lie inside the clip")
    i, j = replace_joins(full, start, end, offset, clip_end)
    fw = _words(full)
    cw = _words(clip, offset)

    def match(w: Mapping[str, Any], side: str, after: int = -1) -> int:
        found = [
            (abs(c["start"] - w["start"]), k)
            for k, c in enumerate(cw)
            if k > after
            and _norm(c["word"]) == _norm(w["word"])
            and abs(c["start"] - w["start"]) < JOIN_TOLERANCE_SECONDS
        ]
        if not found:
            raise SpliceError(
                f"the join {side} the stretch („{w['word']}“ at {w['start']:.1f} s) "
                "is not in the clip at that time; choose other ends"
            )
        return min(found)[1]

    ci = match(fw[i], "before")
    cj = match(fw[j], "after", ci)
    ins = cw[ci + 1 : cj]
    if not ins:
        raise SpliceError("the clip has no words between the joins: nothing to put in")
    words = fw[: i + 1] + ins + fw[j:]
    if any(words[k]["start"] > words[k + 1]["start"] + 0.5 for k in range(len(words) - 1)):
        raise SpliceError("words out of order")
    report = ReplaceReport(
        replaced_from=start,
        replaced_to=end,
        removed=j - i - 1,
        inserted=len(ins),
        join_before=fw[i]["word"],
        join_after=fw[j]["word"],
        words_before=[w["word"] for w in fw[max(i - 7, 0) : i + 1]]
        + ["‖"]
        + [w["word"] for w in ins[:8]],
        words_after=[w["word"] for w in ins[-8:]] + ["‖"] + [w["word"] for w in fw[j : j + 8]],
        total_words=len(words),
    )
    out = copy.deepcopy(dict(full))
    _rebuild(out, words)
    return out, report


def seam_words(
    full: Mapping[str, Any], clip: Mapping[str, Any], offset: float, lo: float, hi: float
) -> tuple[list[str], list[str]]:
    """``second:word`` for the transcript's and the clip's words between ``lo`` and ``hi``."""

    def show(ws: list[dict[str, Any]]) -> list[str]:
        return [f"{w['start']:.1f}:{w['word']}" for w in ws if lo <= w["start"] <= hi]

    return show(_words(full)), show(_words(clip, offset))


def stitch(
    pieces: Sequence[tuple[float, float, Mapping[str, Any]]],
    *,
    duration: float,
    audio_filepath: str,
) -> dict[str, Any]:
    """One transcript from pieces given as (start, end, piece transcript), in order."""
    if not pieces:
        raise SpliceError("no pieces")
    words: list[dict[str, Any]] = []
    usage: dict[str, Any] = {}
    for k, (start, end, piece) in enumerate(pieces):
        ws = _words(piece, start)
        late = [w for w in ws if w["start"] > end + 0.5]
        if late:
            raise SpliceError(f"piece {k + 1}: {len(late)} words past its end")
        piece_usage = piece["meta"].get("generation_params", {}).get("usage") or {}
        for key, value in piece_usage.items():
            if isinstance(value, int | float):
                usage[key] = usage.get(key, 0) + value
        words += ws
    if any(words[k]["start"] > words[k + 1]["start"] + 0.5 for k in range(len(words) - 1)):
        raise SpliceError("words out of order")
    first = pieces[0][2]["meta"]
    params = dict(first.get("generation_params") or {})
    params["usage"] = usage
    out: dict[str, Any] = {
        "meta": {
            "backend": first["backend"],
            "model": first["model"],
            "audio_filepath": audio_filepath,
            "duration": round(duration, 3),
            "generation_params": params,
        },
        "segments": [],
    }
    _rebuild(out, words)
    return out
