"""Finish one recording's Gemini transcript: gaps, then autocorrection.

The pipeline only sends the audio to Gemini and saves the transcript. This
command is the manual step after it; see ``docs/gemini-finish.md``.

Working files for a recording live under
``<state home>/gemini-finish/<catalog id>/<audio hash>/``:

- ``gemini-original.json``: the transcript as the pipeline saved it, kept on
  first use;
- ``requests/<start>-<length>/``: stretches sent to Gemini again, and the
  answers (an answer is reused, not paid for twice);
- ``before-review.json``: the transcript after gap work, before the review is
  applied; ``apply`` always starts from it;
- ``review/``: the text to read, the briefs, the reviewers' answers;
- ``review.json``: the merged review, including its "unsure" notes.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import wave
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from besedy.config.settings import resolve_config_path
from besedy.core.paths import (
    PROJECT_ROOT,
    require_timestamped_transcripts_root,
    resolve_audio_artifacts_root,
    resolve_transcripts_root,
)
from besedy.core.paths_runtime import resolve_state_home
from besedy.lib.data.atomic_io import atomic_write_text
from besedy.lib.data.encoding import load_json_utf8
from besedy.lib.gemini_finish import cut as cutting
from besedy.lib.gemini_finish import review as rv
from besedy.lib.gemini_finish import scan as scanning
from besedy.lib.gemini_finish import splice
from besedy.lib.runtime.backend_runtime import build_python_backend_process, forward_host_env
from besedy.lib.validation.schema import validate_transcript_schema
from besedy.lib.workflow.config import WorkflowConfig, select_transcription_workflow
from besedy.lib.workflow.paths import sanitize_model_identifier
from besedy.lib.workflow.runner import GEMINI_CONTAINER_VOCABULARY_PATH, GEMINI_SCRIPT_PATH

GEMINI = "gemini-transcribe"
RULER = "faster-whisper"
BRIEF_TEMPLATE = Path("gemini-finish") / "review-brief.md"  # next to besedy.toml
HASH_RE = re.compile(r"^[0-9a-f]{64}$")


class FinishError(RuntimeError):
    """A step cannot go on; the message says why."""


@dataclass(frozen=True)
class Recording:
    audio_hash: str
    catalog_id: str
    config: WorkflowConfig
    transcript: Path
    ruler: Path | None
    audio: Path
    work: Path

    @property
    def original(self) -> Path:
        return self.work / "gemini-original.json"

    @property
    def before_review(self) -> Path:
        return self.work / "before-review.json"

    @property
    def review_dir(self) -> Path:
        return self.work / "review"

    @property
    def review(self) -> Path:
        return self.work / "review.json"


def _backend_path(root: Path, cfg: WorkflowConfig, audio_hash: str) -> Path:
    component = cfg.output_component(sanitize_model_identifier)
    return root / cfg.workflow_label / component / audio_hash / "transcript.json"


def resolve_recording(args: argparse.Namespace) -> Recording:
    audio_hash = args.audio_hash.strip().lower()
    if not HASH_RE.fullmatch(audio_hash):
        raise FinishError("give the full 64-character audio hash")
    root = resolve_transcripts_root(args.transcripts_root)
    catalog_id = require_timestamped_transcripts_root(root)
    config = select_transcription_workflow(GEMINI)
    if args.ruler:
        ruler: Path | None = root / args.ruler / audio_hash / "transcript.json"
    else:
        try:
            ruler = _backend_path(root, select_transcription_workflow(RULER), audio_hash)
        except RuntimeError:
            ruler = None
    audio = (
        Path(args.audio).expanduser()
        if args.audio
        else resolve_audio_artifacts_root() / f"audio_staged_{catalog_id}" / f"{audio_hash}.wav"
    )
    work = resolve_state_home() / "gemini-finish" / catalog_id / audio_hash
    return Recording(
        audio_hash, catalog_id, config, _backend_path(root, config, audio_hash), ruler, audio, work
    )


def _load(path: Path) -> dict[str, Any]:
    return load_json_utf8(path)


def _write(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _keep_original(rec: Recording) -> None:
    """Keep the transcript as the pipeline saved it, before anything changes it."""
    if rec.original.exists() or not rec.transcript.exists():
        return
    data = _load(rec.transcript)
    meta = data.get("meta") or {}
    if (
        "vad_segments" in data
        or "filled_holes" in meta
        or "review" in meta.get("generation_params", {})
    ):
        return  # changed before this command kept copies; nothing untouched to keep
    rec.original.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(rec.transcript, rec.original)
    print(f"kept the untouched transcript: {rec.original}")


def _review_source(rec: Recording) -> dict[str, Any]:
    """The transcript a review is written against and applied to."""
    if rec.before_review.exists():
        return _load(rec.before_review)
    if not rec.transcript.exists():
        raise FinishError(f"no Gemini transcript: {rec.transcript}")
    data = _load(rec.transcript)
    if "vad_segments" in data:
        raise FinishError(
            f"the transcript is already cut but {rec.before_review} is missing; "
            "restore the copy before reviewing again"
        )
    return data


def _wav_seconds(path: Path) -> float:
    with wave.open(str(path), "rb") as handle:
        return handle.getnframes() / handle.getframerate()


def request_stretch(
    rec: Recording, start: int, length: int, *, again: bool = False
) -> dict[str, Any]:
    """Gemini's transcript of ``length`` seconds from ``start``; an earlier answer is reused."""
    folder = rec.work / "requests" / f"{start}-{length}"
    # the workflow names its output after the audio file, which must look like an audio hash
    stem = hashlib.sha256(f"{rec.audio_hash}:{start}:{length}".encode()).hexdigest()
    out = folder / "out"
    found = sorted(out.glob(f"*/{stem}/transcript.json"))
    if found and not again:
        return _load(found[0])
    if not rec.audio.is_file():
        raise FinishError(f"no staged audio: {rec.audio}")
    folder.mkdir(parents=True, exist_ok=True)
    clip = folder / f"{stem}.wav"
    subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-ss",
            str(start),
            "-t",
            str(length),
            "-i",
            str(rec.audio),
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            str(clip),
        ],
        check=True,
    )
    env = forward_host_env("GEMINI_API_KEY")
    if not env:
        raise FinishError("GEMINI_API_KEY is not set in this shell")
    argv = [
        "--output-dir",
        str(out),
        "--model",
        rec.config.model_name,
        "--language",
        rec.config.language,
    ]
    config_files: dict[Path, Path] = {}
    if rec.config.vocabulary_file:
        config_files[Path(rec.config.vocabulary_file).resolve()] = GEMINI_CONTAINER_VOCABULARY_PATH
        argv += ["--vocabulary-file", str(GEMINI_CONTAINER_VOCABULARY_PATH)]
    argv += ["--audio", str(clip)]
    out.mkdir(exist_ok=True)
    process = build_python_backend_process(
        backend_id=GEMINI,
        display_name=GEMINI,
        script_path=GEMINI_SCRIPT_PATH,
        script_args=argv,
        docker_service=GEMINI,
        extra_env=env,
        config_files=config_files,
        input_paths=[clip],
        output_paths=[out],
    )
    result = subprocess.run(
        process.argv,
        env={**os.environ, **(process.extra_env or {})},
        cwd=str(PROJECT_ROOT),
        check=False,
    )
    clip.unlink(missing_ok=True)
    found = sorted(out.glob(f"*/{stem}/transcript.json"))
    if result.returncode != 0 or not found:
        raise FinishError(f"Gemini returned no transcript for {start}-{start + length} s")
    return _load(found[0])


def handle_scan(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    if not rec.transcript.exists():
        raise FinishError(f"no Gemini transcript: {rec.transcript}")
    _keep_original(rec)
    data = _load(rec.transcript)
    meta = data["meta"]
    gp = meta.get("generation_params", {})
    ruler = _load(rec.ruler) if rec.ruler and rec.ruler.exists() else None
    words = scanning.transcript_words(data)
    print(
        f"{rec.audio_hash[:8]} | {len(words)} words, {len(data['segments'])} segments | "
        f"duration {scanning.clock(float(meta.get('duration') or 0))} | vocabulary terms "
        f"{gp.get('vocabulary_terms')} | gaps filled {len(meta.get('filled_holes', []))} | "
        f"pieces {len(meta.get('assembled_from_pieces', []))} | reviewed {'review' in gp} | "
        f"cut {'vad_segments' in data}"
    )
    if ruler is None:
        print("no ruler transcript: holes and thin stretches are not checked", file=sys.stderr)
    for f in scanning.scan(data, ruler):
        send = f" | send --start {f.request[0]} --length {f.request[1]}" if f.request else ""
        print(f"  {f.kind:8} {scanning.clock(f.start)}-{scanning.clock(f.end)} {f.detail}{send}")
    return 0


def handle_fill(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    if not rec.transcript.exists():
        raise FinishError(f"no Gemini transcript: {rec.transcript}")
    _keep_original(rec)
    full = _load(rec.transcript)
    clip = request_stretch(rec, args.start, args.length, again=args.again)
    if args.show_seam:
        lo, hi = args.show_seam
        ours, theirs = splice.seam_words(full, clip, args.start, lo, hi)
        print("transcript:", " ".join(ours))
        print("clip:      ", " ".join(theirs))
    try:
        filled, report = splice.fill_gap(
            full,
            clip,
            args.start,
            tail=args.tail,
            drop_lead=args.drop_lead,
            drop_tail=args.drop_tail,
            seam_checked=args.seam_checked,
        )
    except splice.SpliceError as exc:
        if exc.report:
            print("\n".join(exc.report.lines()))
        raise FinishError(str(exc)) from exc
    print("\n".join(report.lines()))
    if args.apply:
        _write(rec.transcript, filled)
        print(f"written {rec.transcript}")
    else:
        print("dry run: add --apply to write it")
    return 0


def handle_pieces(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    cuts = sorted(set(args.cuts))
    if not cuts or cuts[0] != 0:
        raise FinishError("the cuts start with 0")
    duration = _wav_seconds(rec.audio)
    ends = cuts[1:] + [int(duration) + 1]
    pieces: list[tuple[float, float, dict[str, Any]]] = []
    failed_in_a_row = 0
    for k, (start, end) in enumerate(zip(cuts, ends, strict=True)):
        answer = None
        for _ in range(2):  # a failed piece is retried once
            try:
                answer = request_stretch(rec, start, end - start, again=args.again)
                break
            except FinishError as exc:
                print(f"piece {k + 1}/{len(cuts)} from {start} s failed: {exc}", flush=True)
        if answer is None:
            failed_in_a_row += 1
            if failed_in_a_row == 2:
                raise FinishError("two pieces in a row failed; stopping")
            continue
        failed_in_a_row = 0
        print(
            f"piece {k + 1}/{len(cuts)} from {start} s: {answer['meta']['num_words']} words",
            flush=True,
        )
        pieces.append((float(start), float(min(end, duration)), answer))
    if len(pieces) != len(cuts):
        raise FinishError("not every piece came back; nothing joined")
    joined = splice.stitch(pieces, duration=duration, audio_filepath=str(rec.audio))
    target = rec.work / "joined.json"
    _write(target, joined)
    print(f"joined {joined['meta']['num_words']} words into {target}")
    if args.apply:
        if rec.transcript.exists():
            raise FinishError("a transcript exists already; compare it with the joined one by hand")
        _write(rec.transcript, joined)
        _keep_original(rec)
        print(f"written {rec.transcript}")
    return 0


def handle_review_prepare(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    source = _review_source(rec)
    template_path = Path(args.brief_template or resolve_config_path().parent / BRIEF_TEMPLATE)
    if not template_path.exists():
        raise FinishError(f"no brief template: {template_path}")
    text = rv.numbered_text(source)
    rec.review_dir.mkdir(parents=True, exist_ok=True)
    text_file = rec.review_dir / "text.txt"
    atomic_write_text(text_file, text, encoding="utf-8")
    briefs = rv.render_briefs(
        template_path.read_text(encoding="utf-8"),
        text_file=str(text_file),
        segments=len(source["segments"]),
        size_kb=round(len(text.encode()) / 1024),
        vocabulary_file=str(rec.config.vocabulary_file or "(none)"),
        output_dir=str(rec.review_dir),
        work_dir=str(rec.review_dir / "scratch"),
    )
    for brief in briefs:
        path = rec.review_dir / f"brief{'-' + brief.name if brief.name else ''}.md"
        atomic_write_text(path, brief.text, encoding="utf-8")
        print(f"{path} -> {rec.review_dir / brief.output_name}")
    print(f"{len(briefs)} brief(s): give each to one reviewer, then run review-merge")
    return 0


def _parts(rec: Recording) -> list[Path]:
    raw = rec.review_dir / "review.raw.json"
    parts = sorted(
        rec.review_dir.glob("review.part*.json"), key=lambda p: int(re.sub(r"\D", "", p.name))
    )
    return [raw] if raw.exists() else parts


def _print_check(result: rv.Applied, review: dict[str, Any]) -> None:
    print(
        f"replacements {len(review['replacements'])} | would apply {len(result.applied)} | "
        f"words changed {result.words_changed} | skipped {len(result.skipped)} | "
        f"unsure {len(review.get('unsure', []))}"
    )
    for item, why in result.skipped:
        print(f"  skipped ({why}): {json.dumps(item, ensure_ascii=False)[:200]}")


def _check_text_unchanged(rec: Recording, source: dict[str, Any]) -> None:
    text_file = rec.review_dir / "text.txt"
    if text_file.exists() and text_file.read_text(encoding="utf-8") != rv.numbered_text(source):
        raise FinishError("the transcript changed after the review text was written; prepare again")


def handle_review_merge(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    source = _review_source(rec)
    _check_text_unchanged(rec, source)
    if rec.review.exists() and not args.force:
        raise FinishError(f"{rec.review} exists (it may hold your edits); --force replaces it")
    parts = _parts(rec)
    if not parts:
        raise FinishError(f"no reviewer answers in {rec.review_dir}")
    review = rv.merge_reviews([_load(p) for p in parts])
    widened, rematched = rv.tidy(review, source)
    _write(rec.review, review)
    print(
        f"merged {len(parts)} answer(s) into {rec.review} | widened {widened} | re-matched {rematched}"
    )
    _print_check(rv.check_review(source, review), review)
    return 0


def handle_review_unsure(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    review = _load(rec.review)
    moved = rv.move_to_unsure(review, args.texts, args.note)
    _write(rec.review, review)
    print(f"moved {moved} replacement(s) to unsure")
    _print_check(rv.check_review(_review_source(rec), review), review)
    return 0


def handle_apply(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    source = _review_source(rec)
    _check_text_unchanged(rec, source)
    review_path = Path(args.review) if args.review else rec.review
    review = _load(review_path)
    data = json.loads(json.dumps(source))
    removed = None
    if args.drop_repeat:
        first, last = (int(x) for x in args.drop_repeat.split("-"))
        removed = cutting.repeat_block(data, first, last)  # numbers of the unreviewed text
    result = rv.apply_review(data, review)
    if result.skipped:
        _print_check(result, review)
        raise FinishError("every replacement must apply; fix or remove the skipped ones")
    if removed:
        cutting.drop_segments(data, first, last)
        print(f"removed repeated segments {first}-{last}: {removed['words']} words")
    summary = cutting.cut(data)
    checked = cutting.verify(data)
    issues = validate_transcript_schema(data, canonical=True)
    if issues:
        raise FinishError("schema: " + "; ".join(issues[:5]))
    gp = data["meta"].setdefault("generation_params", {})
    if removed:
        gp["removed_repeats"] = [removed]
    gp["segmentation"] = {**cutting.segmentation_params(), "segments": summary["regions"]}
    gp["review"] = {
        "replacements": len(result.applied),
        "words_changed": result.words_changed,
        "unsure": len(review.get("unsure", [])),
        "reviewed_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "review_sha256": hashlib.sha256(review_path.read_bytes()).hexdigest(),
    }
    print(
        f"applied {len(result.applied)} replacements, {result.words_changed} words changed | "
        f"{summary['words']} words in {summary['regions']} regions (audio median "
        f"{summary['audio_median']} s, max {summary['audio_max']} s) | {checked['spans']} spans, "
        f"max {checked['span_audio_max']} s | unsure {len(review.get('unsure', []))}"
    )
    if args.dry_run:
        print("dry run: nothing written")
        return 0
    if not rec.before_review.exists():
        _write(rec.before_review, source)
    _write(rec.transcript, data)
    print(f"written {rec.transcript}")
    return 0


def register_parser(
    subparsers: argparse._SubParsersAction,  # type: ignore[type-arg]
    formatter_class: type[argparse.HelpFormatter],
) -> argparse.ArgumentParser:
    """Register the 'gemini-finish' subparser."""
    parser = subparsers.add_parser(
        "gemini-finish",
        help="Finish one recording's Gemini transcript: gaps, then autocorrection",
        description=(
            "The manual step after the pipeline saved a recording's Gemini transcript: "
            "find gaps and send them to Gemini again, then apply a reviewed list of word "
            "replacements and cut the transcript into the regions a transcript check needs. "
            "Working files go to <state home>/gemini-finish/<catalog id>/<audio hash>/. "
            "See docs/gemini-finish.md."
        ),
        formatter_class=formatter_class,
    )
    steps = parser.add_subparsers(dest="step", required=True)

    def step(name: str, help_text: str, handler: Any) -> argparse.ArgumentParser:
        p = steps.add_parser(
            name, help=help_text, description=help_text, formatter_class=formatter_class
        )
        p.add_argument("audio_hash", help="The recording's full audio hash")
        p.add_argument(
            "--transcripts-root",
            type=Path,
            default=None,
            help="Transcripts root (default: from config)",
        )
        p.add_argument(
            "--ruler",
            default=None,
            help="Backend key of the transcript used to find left-out speech "
            "(default: the configured faster-whisper variant)",
        )
        p.add_argument(
            "--audio", default=None, help="Staged WAV (default: the catalog's staged audio)"
        )
        p.set_defaults(func=lambda a: _run(handler, a))
        return p

    step("scan", "List holes, long pauses, thin stretches, loops and squeezes", handle_scan)

    fill = step(
        "fill", "Send a stretch to Gemini again and put its words into the hole", handle_fill
    )
    fill.add_argument("--start", type=int, required=True, help="Second the stretch starts at")
    fill.add_argument("--length", type=int, required=True, help="Seconds to send")
    fill.add_argument(
        "--tail", action="store_true", help="The hole runs to the end of the recording"
    )
    fill.add_argument("--drop-lead", type=int, default=0, help="Leave out this many leading words")
    fill.add_argument("--drop-tail", type=int, default=0, help="Leave out this many trailing words")
    fill.add_argument("--seam-checked", action="store_true", help="Accept joins you have looked at")
    fill.add_argument(
        "--show-seam",
        type=float,
        nargs=2,
        metavar=("FROM", "TO"),
        help="Print both texts' words between these seconds",
    )
    fill.add_argument(
        "--again", action="store_true", help="Send the stretch again, not the saved answer"
    )
    fill.add_argument(
        "--apply", action="store_true", help="Write the transcript (default: dry run)"
    )

    pieces = step("pieces", "Send a recording in pieces and join them", handle_pieces)
    pieces.add_argument(
        "--cuts",
        type=int,
        nargs="+",
        required=True,
        help="Seconds each piece starts at, from 0; cut at pauses",
    )
    pieces.add_argument("--again", action="store_true", help="Send the pieces again")
    pieces.add_argument(
        "--apply",
        action="store_true",
        help="Write the joined transcript when the recording has none",
    )

    prepare = step(
        "review-prepare",
        "Write the text to review and the reviewer brief(s)",
        handle_review_prepare,
    )
    prepare.add_argument(
        "--brief-template",
        default=None,
        help=f"Brief template (default: {BRIEF_TEMPLATE} next to besedy.toml)",
    )

    merge = step(
        "review-merge",
        "Merge the reviewers' answers and check every replacement",
        handle_review_merge,
    )
    merge.add_argument("--force", action="store_true", help="Replace an existing review.json")

    unsure = step("review-unsure", "Move replacements to the unsure list", handle_review_unsure)
    unsure.add_argument("texts", nargs="+", help="The 'from' text of each replacement to move")
    unsure.add_argument("--note", default=None, help="Note for the moved items")

    apply = step("apply", "Apply the review and cut the transcript into regions", handle_apply)
    apply.add_argument(
        "--review", default=None, help="Review file (default: the merged review.json)"
    )
    apply.add_argument(
        "--drop-repeat",
        default=None,
        metavar="A-B",
        help="Remove segments A to B, which repeat the words right before them",
    )
    apply.add_argument("--dry-run", action="store_true", help="Check only; write nothing")

    return parser


def _run(handler: Any, args: argparse.Namespace) -> int:
    """Run a step, reporting a refusal as one line instead of a traceback."""
    try:
        return int(handler(args))
    except (FinishError, rv.ReviewError, cutting.CutError, splice.SpliceError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
