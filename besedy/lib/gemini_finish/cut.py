"""Cut a Gemini transcript into the regions a transcript check is made from.

The service returns words, not the speech regions a check cuts its spans
along (``vad_segments``, see ``besedy/lib/correction_segmentation.py``). The
regions are made from the transcript's own words, the way a VAD cuts audio:
a long pause ends a segment, anything too long is split at its best pause (a
sentence end if there is one), a very short piece joins a close neighbour.
The segments divide the word list, so no word is lost or moved. Each segment
gets the audio from the pause before its first word to shortly after its last
word.
"""

from __future__ import annotations

import statistics
from collections.abc import Mapping
from typing import Any

from besedy.lib import correction_segmentation as cs

MIN_SILENCE = 1.0  # a pause this long always ends a segment
MAX_SPEECH = 28.0  # no segment's words span more than this
MIN_SPEECH = 2.0  # a shorter segment joins a neighbour when it is close
JOIN_GAP = 3.0
MAX_WORD = 1.5  # a word stamped longer than this has its end cut over a pause
LEAD = 10.0  # how much of the pause before a segment its audio takes
TRAIL = 0.5  # audio kept after a segment's last word
MAX_AUDIO = 30.0  # no segment's audio is longer than this
TOUCH = 0.6  # neighbours closer than this share one boundary
APART = 1.001  # the check keeps two segments apart when this much audio lies between them
APART_FROM = 2.0  # a pause at least this long leaves that much between its two segments
MARGIN = 0.002  # words stay this far inside their segment's audio


class CutError(ValueError):
    """The transcript cannot be cut, or the cut does not hold."""


def _flat_words(transcript: Mapping[str, Any]) -> list[dict[str, Any]]:
    ws: list[dict[str, Any]] = []
    for s in transcript["segments"]:
        words = s["words"]
        for k, w in enumerate(words):
            start = float(w["start"])
            end = min(max(float(w["end"]), start), start + MAX_WORD)
            ws.append({"w": w, "start": start, "end": end, "sent_end": k == len(words) - 1})
    if any(b["start"] < a["start"] for a, b in zip(ws, ws[1:], strict=False)):
        raise CutError("word starts go backwards")
    for a, b in zip(ws, ws[1:], strict=False):
        a["end"] = min(a["end"], b["start"])
    return ws


def _segment(ws: list[dict[str, Any]]) -> list[tuple[int, int]]:
    """Half-open word ranges that divide the whole word list."""

    def length(a: int, b: int) -> float:
        return ws[b - 1]["end"] - ws[a]["start"]

    def pause(i: int) -> float:
        return ws[i]["start"] - ws[i - 1]["end"]

    pieces, a = [], 0
    for i in range(1, len(ws)):
        if pause(i) >= MIN_SILENCE:
            pieces.append((a, i))
            a = i
    pieces.append((a, len(ws)))
    out: list[tuple[int, int]] = []

    def split(a: int, b: int) -> None:
        if length(a, b) <= MAX_SPEECH or b - a < 2:
            out.append((a, b))
            return
        best: tuple[float, int] | None = None
        for i in range(a + 1, b):
            if length(a, i) > MAX_SPEECH and best is not None:
                break
            score = (
                pause(i)
                + (0.6 if ws[i - 1]["sent_end"] else 0)
                + 0.02 * min(length(a, i), length(i, b))
            )
            if best is None or score > best[0]:
                best = (score, i)
        assert best is not None
        split(a, best[1])
        split(best[1], b)

    for a, b in pieces:
        split(a, b)
    merged: list[tuple[int, int]] = []
    for a, b in out:
        if (
            merged
            and (length(a, b) < MIN_SPEECH or length(*merged[-1]) < MIN_SPEECH)
            and pause(a) <= JOIN_GAP
            and ws[b - 1]["end"] - ws[merged[-1][0]]["start"] <= MAX_SPEECH
        ):
            merged[-1] = (merged[-1][0], b)
        else:
            merged.append((a, b))
    return merged


def _audio_windows(
    ws: list[dict[str, Any]], segs: list[tuple[int, int]]
) -> list[tuple[float, float]]:
    """One (start, end) per segment, in order, never overlapping, each holding its words."""
    lows, highs = [0.0] * len(segs), [0.0] * len(segs)
    for k, (a, b) in enumerate(segs):
        first, last = ws[a]["start"], ws[b - 1]["end"]
        if k == 0:
            lows[k] = max(first - min(LEAD, MAX_AUDIO - (last - first) - TRAIL), 0.0)
        if k + 1 == len(segs):
            highs[k] = last + TRAIL
            break
        nxt_first = ws[segs[k + 1][0]]["start"]
        nxt_last = ws[segs[k + 1][1] - 1]["end"]
        gap = nxt_first - last
        if gap <= TOUCH:
            highs[k] = lows[k + 1] = nxt_first - MARGIN
        else:
            highs[k] = last + TRAIL
            room = MAX_AUDIO - (nxt_last - nxt_first) - TRAIL
            floor = highs[k] + APART if gap >= APART_FROM else highs[k]
            lows[k + 1] = max(floor, nxt_first - min(LEAD, room))
    for k, (a, _) in enumerate(segs):  # a segment running up to its neighbour gives up lead audio
        if highs[k] - lows[k] > MAX_AUDIO:
            lows[k] = min(highs[k] - MAX_AUDIO, ws[a]["start"])
    for k, (a, b) in enumerate(segs):  # keep every word safely inside
        lo, hi = lows[k] + MARGIN, highs[k] - MARGIN
        for i in range(a, b):
            w = ws[i]["w"]
            start = min(max(float(w["start"]), lo), hi)
            if start != w["start"]:
                w["start"] = round(start, 6)
            if w["end"] < w["start"]:
                w["end"] = w["start"]
    flat = [x["w"] for x in ws]
    for p, w in zip(flat, flat[1:], strict=False):
        if p["end"] > w["start"]:
            p["end"] = w["start"]
    return list(zip(lows, highs, strict=True))


def cut(transcript: dict[str, Any]) -> dict[str, Any]:
    """Set ``vad_segments`` on the transcript from its own words; return a summary."""
    ws = _flat_words(transcript)
    if not ws:
        raise CutError("the transcript has no words")
    segs = _segment(ws)
    if [i for a, b in segs for i in range(a, b)] != list(range(len(ws))):
        raise CutError("the segments do not divide the words")
    wins = _audio_windows(ws, segs)
    if not all(a < b for a, b in wins) or any(
        x[1] > y[0] for x, y in zip(wins, wins[1:], strict=False)
    ):
        raise CutError("the regions overlap")
    for (a, b), (lo, hi) in zip(segs, wins, strict=True):
        if not (lo < ws[a]["w"]["start"] < hi and lo < ws[b - 1]["w"]["start"] < hi):
            raise CutError("a word lies outside its region")
    transcript["vad_segments"] = [{"start": round(a, 6), "end": round(b, 6)} for a, b in wins]
    for s in transcript["segments"]:
        if s["words"]:
            s["start"] = s["words"][0]["start"]
            s["end"] = max(s["words"][-1]["end"], s["words"][0]["start"])
    speech = [ws[b - 1]["end"] - ws[a]["start"] for a, b in segs]
    audio = [hi - lo for lo, hi in wins]
    return {
        "regions": len(segs),
        "words": len(ws),
        "speech_median": round(statistics.median(speech), 1),
        "speech_max": round(max(speech), 1),
        "audio_median": round(statistics.median(audio), 1),
        "audio_max": round(max(audio), 1),
        "sentence_ends": round(sum(ws[b - 1]["sent_end"] for _, b in segs) / len(segs), 2),
    }


def segmentation_params() -> dict[str, Any]:
    return {
        "method": "own words",
        "min_silence": MIN_SILENCE,
        "max_speech": MAX_SPEECH,
        "min_speech": MIN_SPEECH,
        "lead": LEAD,
        "trail": TRAIL,
        "max_audio": MAX_AUDIO,
        "apart": APART,
        "apart_from": APART_FROM,
    }


def verify(transcript: Mapping[str, Any]) -> dict[str, Any]:
    """Check the cut against the check's own segmentation; raise on any fault.

    Every word lands in exactly one span, in order, inside that span's audio;
    the span texts together are the whole transcript; no span is cut inside a
    region; no span is longer than 30 s.
    """
    seg = cs.segment_transcript(transcript)
    words = [w for s in transcript["segments"] for w in s["words"]]
    placed = [i for sp in seg.spans for i in sp.word_indices]
    if placed != list(range(len(words))):
        raise CutError(f"words missing or out of order: {len(placed)} placed of {len(words)}")
    full = " ".join(s["text"] for s in transcript["segments"] if s["text"])
    if " ".join(sp.text for sp in seg.spans if sp.text) != full:
        raise CutError("the span texts differ from the transcript text")
    outside = [
        i
        for sp in seg.spans
        for i in sp.word_indices
        if not sp.start_seconds <= words[i]["start"] <= sp.end_seconds
    ]
    if outside:
        raise CutError(f"{len(outside)} words start outside their span's audio")
    regions = [(float(v["start"]), float(v["end"])) for v in transcript["vad_segments"]]
    edges = {round(a * cs.SAMPLE_RATE) for a, _ in regions} | {
        round(b * cs.SAMPLE_RATE) for _, b in regions
    }
    if not all(sp.start_sample in edges and sp.end_sample in edges for sp in seg.spans):
        raise CutError("a span is cut inside a region")
    lengths = [sp.end_seconds - sp.start_seconds for sp in seg.spans]
    if max(lengths) > 30.01:
        raise CutError(f"a span of {max(lengths):.1f} s")
    return {
        "spans": len(seg.spans),
        "span_audio_median": round(statistics.median(lengths), 1),
        "span_audio_max": round(max(lengths), 1),
        "empty_spans": sum(1 for sp in seg.spans if not sp.text),
        "segmentation_version": seg.version,
    }


def repeat_block(transcript: Mapping[str, Any], first: int, last: int) -> dict[str, Any]:
    """Segments ``first``..``last`` when they repeat, word for word, the words right before them.

    That is text the engine wrote twice, not speech; anything else is an error.
    """
    segs = transcript["segments"]
    if not 0 < first <= last < len(segs):
        raise CutError("no such segments")
    gone = [w["word"] for s in segs[first : last + 1] for w in s["words"]]
    before = [w for s in segs[:first] for w in s["words"]][-len(gone) :]
    if not gone or gone != [w["word"] for w in before]:
        raise CutError(f"segments {first}-{last} do not repeat the words before them")
    return {
        "segments": [first, last],
        "words": len(gone),
        "stamped_from": float(segs[first]["start"]),
        "stamped_to": float(segs[last]["end"]),
        "repeats_from": float(before[0]["start"]),
        "repeats_to": float(before[-1]["end"]),
    }


def drop_segments(transcript: dict[str, Any], first: int, last: int) -> None:
    del transcript["segments"][first : last + 1]
    meta = transcript["meta"]
    meta["num_segments"] = len(transcript["segments"])
    meta["num_words"] = sum(len(s["words"]) for s in transcript["segments"])
    meta["transcript_text"] = " ".join(s["text"] for s in transcript["segments"])
