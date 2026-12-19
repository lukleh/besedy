"""Rebuild a Gemini transcript from the files in its folder.

``transcript.json`` records how it was made in ``meta.derivation``: a version
and an ordered list of steps, each naming the files it used with their
SHA-256. Every step is a pure function of those files, so the transcript can
always be rebuilt from them and checked against what is stored::

    response   the service's answer for the whole recording
    pieces     answers for the pieces of a recording sent in parts, joined
    legacy     a transcript made by earlier tools that cannot be replayed;
               replaces everything before it
    fill       an answer for a stretch sent again, put into the hole it fills
    replace    an answer for a stretch sent again, replacing the transcript's
               words between two words both share
    review     word replacements applied to the text the review was written
               against, optionally dropping a block the service wrote twice
    cut        regions for the transcript check, from the transcript's own words

Fill and replace steps come before the review; review and cut come last.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from besedy.lib.gemini_finish import cut as cutting
from besedy.lib.gemini_finish import review as rv
from besedy.lib.gemini_finish import splice
from besedy.lib.workflow import gemini_transcript as gt

PRE_REVIEW_STEPS = ("response", "pieces", "legacy", "fill", "replace")


class DerivationError(ValueError):
    """The steps cannot be replayed from the files; the message says which."""


def steps_of(transcript: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The derivation steps a transcript records."""
    derivation = (transcript.get("meta") or {}).get("derivation")
    if not isinstance(derivation, Mapping) or derivation.get("version") != gt.DERIVATION_VERSION:
        raise DerivationError("the transcript records no derivation this code reads")
    steps = derivation.get("steps")
    if not isinstance(steps, list) or not all(isinstance(step, Mapping) for step in steps):
        raise DerivationError("the transcript's derivation has no list of steps")
    return [dict(step) for step in steps]


def pre_review(steps: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """The steps before the review: what a review is written against."""
    out = []
    for step in steps:
        if step["step"] not in PRE_REVIEW_STEPS:
            break
        out.append(dict(step))
    return out


def text_sha256(transcript: Mapping[str, Any]) -> str:
    """Identity of the numbered text a review is written against."""
    return hashlib.sha256(rv.numbered_text(transcript).encode("utf-8")).hexdigest()


class Files:
    """Reads the folder's files and checks each against the SHA-256 a step records.

    ``overrides`` stands in for files not written yet (a dry run), by relative path.
    """

    def __init__(self, folder: Path, overrides: Mapping[str, Any] | None = None) -> None:
        self.folder = folder
        self.overrides = dict(overrides or {})

    def load(self, name: str, sha256: str) -> Any:
        if name in self.overrides:
            raw = gt.dump(self.overrides[name])
        else:
            path = self.folder / name
            if not path.is_file():
                raise DerivationError(f"{name} is missing")
            raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != sha256:
            raise DerivationError(f"{name} is not the file the transcript was made from")
        return json.loads(raw)


def _response_transcript(files: Files, step: Mapping[str, Any]) -> dict[str, Any]:
    response = files.load(step["file"], step["sha256"])
    try:
        return gt.transcript_from_response(response, sha256=step["sha256"])
    except gt.ResponseError as exc:
        raise DerivationError(f"{step['file']}: {exc}") from exc


def derive(
    folder: Path, steps: Sequence[Mapping[str, Any]], overrides: Mapping[str, Any] | None = None
) -> dict[str, Any]:
    """The transcript the steps make from the folder's files."""
    try:
        return _derive(folder, steps, overrides)
    except (KeyError, TypeError, AttributeError) as exc:
        raise DerivationError(
            f"a step or a file it names is not in the expected form: {exc!r}"
        ) from exc


def _derive(
    folder: Path, steps: Sequence[Mapping[str, Any]], overrides: Mapping[str, Any] | None
) -> dict[str, Any]:
    files = Files(folder, overrides)
    current: dict[str, Any] | None = None
    seen_review = False
    kinds: list[str] = []
    for k, step in enumerate(steps):
        kind = step["step"]
        if kind in PRE_REVIEW_STEPS and seen_review:
            raise DerivationError(f"step {k + 1} ({kind}) comes after the review")
        if "cut" in kinds or (kind == "review" and "review" in kinds):
            raise DerivationError(f"step {k + 1} ({kind}): one review, then one cut, come last")
        kinds.append(kind)
        if kind in ("response", "pieces") and k != 0:
            raise DerivationError(f"step {k + 1} ({kind}) must be the first")
        if kind == "response":
            current = _response_transcript(files, step)
        elif kind == "pieces":
            parts = []
            for piece in step["pieces"]:
                answer = files.load(piece["file"], piece["sha256"])
                parts.append(
                    (
                        float(piece["start"]),
                        float(piece["end"]),
                        gt.transcript_from_response(answer, sha256=None),
                    )
                )
            current = splice.stitch(
                parts, duration=float(step["duration"]), audio_filepath=step["audio_filepath"]
            )
        elif kind == "legacy":
            current = files.load(step["file"], step["sha256"])
        elif current is None:
            raise DerivationError(f"step {k + 1} ({kind}) has nothing to work on")
        elif kind == "fill":
            clip = gt.transcript_from_response(
                files.load(step["file"], step["sha256"]), sha256=None
            )
            current, _ = splice.fill_gap(
                current,
                clip,
                float(step["start"]),
                tail=bool(step.get("tail")),
                drop_lead=int(step.get("drop_lead", 0)),
                drop_tail=int(step.get("drop_tail", 0)),
                seam_checked=bool(step.get("seam_checked")),
            )
        elif kind == "replace":
            clip = gt.transcript_from_response(
                files.load(step["file"], step["sha256"]), sha256=None
            )
            current, _ = splice.replace_range(
                current,
                clip,
                float(step["start"]),
                float(step["from"]),
                float(step["to"]),
            )
        elif kind == "review":
            seen_review = True
            if text_sha256(current) != step["text_sha256"]:
                raise DerivationError("the review was written against another text")
            review = files.load(step["file"], step["sha256"])
            drop = step.get("drop_repeat")
            if drop:
                cutting.repeat_block(current, int(drop[0]), int(drop[1]))
            result = rv.apply_review(current, review)
            if result.skipped:
                raise DerivationError(
                    f"{len(result.skipped)} replacement(s) of the review do not apply"
                )
            if drop:
                cutting.drop_segments(current, int(drop[0]), int(drop[1]))
        elif kind == "cut":
            seen_review = True
            wanted = {key: step[key] for key in cutting.segmentation_params()}
            if wanted != cutting.segmentation_params():
                raise DerivationError("the cut was made with other parameters than this code's")
            cutting.cut(current)
        else:
            raise DerivationError(f"unknown step {kind!r}")
    if current is None:
        raise DerivationError("no steps")
    current = json.loads(json.dumps(current))
    meta = current.setdefault("meta", {})
    meta["derivation"] = {"version": gt.DERIVATION_VERSION, "steps": [dict(s) for s in steps]}
    return current
