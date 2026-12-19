"""Autocorrection: a reviewed list of word replacements and how it is applied.

A reviewer (today an AI agent given a brief) reads the numbered text and
writes a review::

    {"replacements": [{"segment": 12 | "all", "from": "...", "to": "...", "why": "..."}],
     "unsure": [{"segment": 12, "text": "...", "note": "..."}]}

A replacement swaps an exact run of words for the same number of words, in
one segment or in every segment ("all"). The one exception is a merge: in a
named segment, a run of words the engine split apart becomes one word, which
keeps the first word's start and the last word's end and must spell nearly the
same letters. No word is ever added, and none is removed except by a merge.
What counts as an error is written in the brief, which is deployment
knowledge and lives outside this repository; this module holds only the
mechanics: the text to read, the briefs, merging, checking and applying.
"""

from __future__ import annotations

import copy
import difflib
import math
import string
import unicodedata
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from besedy.lib.gemini_finish.scan import clock

PUNCTUATION = string.punctuation + "„“”‚‘’…–—«»"
MERGE_MIN_SIMILARITY = 0.8  # letters of the joined words against the merged word
MAX_PART_KB = 180  # a longer text is split into parts, one reviewer each
BRIEF_MARKERS = ("@TEXT_FILE@", "@SCOPE@", "@VOCABULARY_FILE@", "@OUTPUT_FILE@", "@WORK_DIR@")


class ReviewError(ValueError):
    """The review or the brief template is not usable."""


def numbered_text(transcript: Mapping[str, Any]) -> str:
    """One line per segment: ``<number>\\t[h:mm:ss]\\t<text>``."""
    lines = [
        f"{i}\t[{clock(float(s['start']))}]\t" + " ".join(w["word"] for w in s.get("words") or [])
        for i, s in enumerate(transcript["segments"])
    ]
    return "\n".join(lines) + "\n"


def part_count(size_kb: int) -> int:
    return max(1, math.ceil(size_kb / MAX_PART_KB))


def answer_names(size_kb: int) -> list[str]:
    """The answer file of each brief for a text of this size, in order."""
    parts = part_count(size_kb)
    if parts == 1:
        return ["review.raw.json"]
    return [f"review.part{k + 1}.json" for k in range(parts)]


@dataclass(frozen=True)
class Brief:
    name: str  # "" for a whole text, "part1", "part2", ... for parts
    text: str
    output_name: str


def render_briefs(
    template: str,
    *,
    text_file: str,
    segments: int,
    size_kb: int,
    vocabulary_file: str,
    output_dir: str,
    work_dir: str,
) -> list[Brief]:
    """The brief(s) for one text; a text over ``MAX_PART_KB`` gets one brief per part.

    The template must hold every marker in ``BRIEF_MARKERS``.
    """
    missing = [m for m in BRIEF_MARKERS if m not in template]
    if missing:
        raise ReviewError(f"the brief template lacks {', '.join(missing)}")
    parts = part_count(size_kb)
    briefs: list[Brief] = []
    for k in range(parts):
        lo, hi = k * segments // parts, (k + 1) * segments // parts - 1
        whole = parts == 1
        name = "" if whole else f"part{k + 1}"
        output_name = answer_names(size_kb)[k]
        scope = f"It has {segments} segments (about {size_kb} KB). " + (
            "Read ALL of it, in order"
            if whole
            else f"Your part is segments {lo} to {hi} only: read ALL of those lines, in order"
        )
        scope += (
            ", in pieces with the Read tool (offset/limit); do not skip parts and do not use "
            "grep as a substitute for reading."
        )
        text = (
            template.replace("@TEXT_FILE@", text_file)
            .replace("@SCOPE@", scope)
            .replace("@VOCABULARY_FILE@", vocabulary_file)
            .replace("@OUTPUT_FILE@", f"{output_dir}/{output_name}")
            .replace("@WORK_DIR@", f"{work_dir}/{name or 'whole'}")
        )
        if not whole:
            text = text.rstrip("\n") + (
                f"\n\nOnly propose replacements and unsure items for segments {lo} to {hi}. "
                'Do not use "segment": "all"; give the segment number each time.\n'
            )
        briefs.append(Brief(name, text, output_name))
    return briefs


def _check_shape(review: Mapping[str, Any]) -> None:
    if not isinstance(review.get("replacements"), list) or not isinstance(
        review.get("unsure", []), list
    ):
        raise ReviewError("a review needs a 'replacements' list and an 'unsure' list")


def merge_reviews(parts: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """One review from the reviews of a text's parts; repeated replacements once."""
    merged: dict[str, Any] = {"replacements": [], "unsure": []}
    seen: set[tuple[str, str, str]] = set()
    for part in parts:
        _check_shape(part)
        for item in part["replacements"]:
            key = (str(item["segment"]), item["from"], item["to"])
            if key not in seen:
                seen.add(key)
                merged["replacements"].append(dict(item))
        merged["unsure"] += [dict(x) for x in part.get("unsure", [])]
    return merged


def _tokens(segment: Mapping[str, Any]) -> list[str]:
    return [w["word"] for w in segment.get("words") or []]


def widen_punctuation(review: dict[str, Any], transcript: Mapping[str, Any]) -> int:
    """Add, for a one-word "all" replacement, the same word with attached punctuation.

    "Mahariši" -> "Maháriši" then also turns "Mahariši," into "Maháriši,". A
    word the text only has with punctuation keeps just those entries.
    """
    tokens = {t for s in transcript["segments"] for t in _tokens(s)}
    have = {(str(x["segment"]), x["from"]) for x in review["replacements"]}
    extra = []
    kept = []
    for item in review["replacements"]:
        if item["segment"] != "all" or len(item["from"].split()) != 1:
            kept.append(item)
            continue
        if item["from"] in tokens or not any(t.strip(PUNCTUATION) == item["from"] for t in tokens):
            kept.append(item)
        for token in sorted(tokens):
            core = token.strip(PUNCTUATION)
            if core == item["from"] and token != item["from"] and ("all", token) not in have:
                extra.append(
                    {
                        "segment": "all",
                        "from": token,
                        "to": token.replace(core, item["to"], 1),
                        "why": f"{item.get('why', '')} (same word with punctuation)".strip(),
                    }
                )
                have.add(("all", token))
    review["replacements"] = kept + extra
    return len(extra)


def rematch_punctuation(review: dict[str, Any], transcript: Mapping[str, Any]) -> int:
    """Fit a segment replacement that misses only by punctuation to the words as written."""
    segments = transcript["segments"]
    fixed = 0
    out = []
    for item in review["replacements"]:
        seg = item["segment"]
        if seg == "all" or not isinstance(seg, int) or not 0 <= seg < len(segments):
            out.append(item)
            continue
        toks, src, dst = _tokens(segments[seg]), item["from"].split(), item["to"].split()
        n = len(src)
        if any(toks[i : i + n] == src for i in range(len(toks) - n + 1)) or len(src) != len(dst):
            out.append(item)
            continue
        bare = [t.strip(PUNCTUATION) for t in src]
        runs = [
            i
            for i in range(len(toks) - n + 1)
            if [t.strip(PUNCTUATION) for t in toks[i : i + n]] == bare
        ]
        if len(runs) != 1:
            out.append(item)
            continue
        old = toks[runs[0] : runs[0] + n]
        new = [
            o.replace(o.strip(PUNCTUATION), d.strip(PUNCTUATION), 1) if o.strip(PUNCTUATION) else d
            for o, d in zip(old, dst, strict=True)
        ]
        out.append(dict(item, **{"from": " ".join(old), "to": " ".join(new)}))
        fixed += 1
    review["replacements"] = out
    return fixed


def tidy(review: dict[str, Any], transcript: Mapping[str, Any]) -> tuple[int, int]:
    """Widen, re-match and order a merged review. Returns (widened, re-matched)."""
    _check_shape(review)
    review.setdefault("unsure", [])
    widened = widen_punctuation(review, transcript)
    rematched = rematch_punctuation(review, transcript)
    # segment entries first: an earlier "all" must not break a segment entry's context
    review["replacements"].sort(key=lambda x: x["segment"] == "all")
    review["unsure"].sort(key=lambda x: x["segment"] if isinstance(x["segment"], int) else 0)
    return widened, rematched


def _letters(text: str) -> str:
    bare = unicodedata.normalize("NFKD", text.lower())
    return "".join(c for c in bare if c.isalnum())


def is_merge(src: Sequence[str], dst: Sequence[str]) -> bool:
    """Whether ``src`` -> ``dst`` joins split words into one with nearly the same letters."""
    if len(src) < 2 or len(dst) != 1:
        return False
    joined, merged = _letters("".join(src)), _letters(dst[0])
    if not joined or not merged:
        return False
    return difflib.SequenceMatcher(None, joined, merged).ratio() >= MERGE_MIN_SIMILARITY


def _problem(item: Mapping[str, Any]) -> str | None:
    """Why a replacement cannot be applied, or None."""
    src, dst = item["from"].split(), item["to"].split()
    if not src or src == dst:
        return "nothing changes"
    if len(src) == len(dst):
        return None
    if not is_merge(src, dst):
        return "word count differs and it is not a merge of split words"
    if item["segment"] == "all":
        return 'a merge names its segment, not "all"'
    return None


@dataclass
class Applied:
    applied: list[dict[str, Any]]
    skipped: list[tuple[dict[str, Any], str]]
    words_changed: int


def apply_review(transcript: dict[str, Any], review: Mapping[str, Any]) -> Applied:
    """Apply the replacements in place; a replacement that matches nothing is skipped."""
    _check_shape(review)
    segments = transcript["segments"]
    for s in segments:
        if s["text"] != " ".join(_tokens(s)):
            raise ReviewError("a segment's text is not its words")
    meta = transcript["meta"]
    joined = meta.get("transcript_text") == " ".join(s["text"] for s in segments)
    counted = meta.get("num_words") == sum(len(_tokens(s)) for s in segments)
    applied: list[dict[str, Any]] = []
    skipped: list[tuple[dict[str, Any], str]] = []
    changed = 0

    def apply(seg: Mapping[str, Any], src: list[str], dst: list[str]) -> int:
        words = seg["words"]
        n = i = 0
        if len(dst) < len(src):  # a merge: one word spanning the run
            while i + len(src) <= len(words):
                if [w["word"] for w in words[i : i + len(src)]] == src:
                    merged = dict(words[i], word=dst[0], end=words[i + len(src) - 1]["end"])
                    words[i : i + len(src)] = [merged]
                    n += len(src)
                i += 1
            return n
        toks = [w["word"] for w in words]
        while i + len(src) <= len(toks):
            if toks[i : i + len(src)] == src:
                for k, token in enumerate(dst):
                    if words[i + k]["word"] != token:
                        words[i + k]["word"] = token
                        n += 1
                i += len(src)
            else:
                i += 1
        return n

    for item in review["replacements"]:
        src, dst = item["from"].split(), item["to"].split()
        problem = _problem(item)
        if problem:
            skipped.append((item, problem))
            continue
        seg = item["segment"]
        if seg == "all":
            targets: Iterable[Mapping[str, Any]] = segments
        elif isinstance(seg, int) and 0 <= seg < len(segments):
            targets = [segments[seg]]
        else:
            targets = []
        n = sum(apply(s, src, dst) for s in targets)
        if n:
            applied.append(item)
            changed += n
        else:
            skipped.append((item, "not found"))
    for s in segments:
        s["text"] = " ".join(_tokens(s))
    if joined:
        meta["transcript_text"] = " ".join(s["text"] for s in segments)
    if counted:  # a merge removes words
        meta["num_words"] = sum(len(_tokens(s)) for s in segments)
    return Applied(applied, skipped, changed)


def check_review(transcript: Mapping[str, Any], review: Mapping[str, Any]) -> Applied:
    """What applying the review would do, without changing the transcript."""
    return apply_review(copy.deepcopy(dict(transcript)), review)


def move_to_unsure(review: dict[str, Any], texts: Sequence[str], note: str | None = None) -> int:
    """Move the replacements whose ``from`` is one of ``texts`` to the unsure list.

    An "all" replacement of the same word with attached punctuation moves with it.
    """
    wanted = set(texts)

    def names(item: Mapping[str, Any]) -> set[str]:
        bare = {item["from"].strip(PUNCTUATION)} if item["segment"] == "all" else set()
        return {item["from"]} | bare

    found = {name for x in review["replacements"] for name in names(x)}
    missing = sorted(wanted - found)
    if missing:
        raise ReviewError(f"no replacement from: {', '.join(missing)}")
    keep, moved = [], 0
    for item in review["replacements"]:
        if names(item) & wanted:
            why = f" ({item['why']})" if item.get("why") else ""
            review.setdefault("unsure", []).append(
                {
                    "segment": item["segment"],
                    "text": item["from"],
                    "note": note
                    or f'reviewer proposed "{item["to"]}"{why}; not certain enough to apply',
                }
            )
            moved += 1
        else:
            keep.append(item)
    review["replacements"] = keep
    return moved
