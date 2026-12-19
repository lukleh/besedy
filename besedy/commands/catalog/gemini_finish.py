"""Finish one recording's Gemini transcript: gaps, then autocorrection.

The pipeline stores the service's answer (``response.json``) and the
transcript built from it. This command is the manual step after that; see
``docs/gemini-finish.md``. Everything it keeps goes into the recording's own
transcript folder, next to the answer (layout in
``besedy/lib/workflow/gemini_transcript.py``); no answer is ever overwritten,
and ``transcript.json`` records the steps it was made by
(``besedy/lib/gemini_finish/derive.py``).

Only the reviewers' drafts (the text to read, the briefs, their answers and
the merged review before it is applied) live outside it, under
``<state home>/gemini-finish/<catalog id>/<audio hash>/``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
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
from besedy.lib.gemini_finish import derive as dv
from besedy.lib.gemini_finish import review as rv
from besedy.lib.gemini_finish import scan as scanning
from besedy.lib.gemini_finish import splice
from besedy.lib.runtime.backend_runtime import (
    BackendRuntimeUnavailableError,
    build_python_backend_process,
    forward_host_env,
)
from besedy.lib.validation.schema import validate_transcript_schema
from besedy.lib.workflow import gemini_transcript as gt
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
    folder: Path  # the recording's transcript folder
    ruler: Path | None
    audio: Path
    drafts: Path  # reviewers' drafts, outside the transcript folder

    @property
    def transcript(self) -> Path:
        return self.folder / gt.TRANSCRIPT_FILE

    @property
    def review(self) -> Path:
        return self.folder / gt.REVIEW_FILE

    @property
    def draft(self) -> Path:
        return self.drafts / "review.json"

    def request(self, start: int, length: int) -> str:
        """The answer's path for a stretch, relative to the folder."""
        return f"{gt.REQUESTS_DIR}/{start}-{length}/{gt.RESPONSE_FILE}"


def _backend_folder(root: Path, cfg: WorkflowConfig, audio_hash: str) -> Path:
    return root / cfg.workflow_label / cfg.output_component(sanitize_model_identifier) / audio_hash


def resolve_recording(args: argparse.Namespace) -> Recording:
    audio_hash = args.audio_hash.strip().lower()
    if not HASH_RE.fullmatch(audio_hash):
        raise FinishError("give the full 64-character audio hash")
    try:
        root = resolve_transcripts_root(args.transcripts_root)
        catalog_id = require_timestamped_transcripts_root(root)
        config = select_transcription_workflow(GEMINI)
    except (RuntimeError, ValueError) as exc:
        raise FinishError(str(exc)) from exc
    if args.ruler:
        ruler: Path | None = root / args.ruler / audio_hash / gt.TRANSCRIPT_FILE
    else:
        try:
            ruler_cfg = select_transcription_workflow(RULER)
            ruler = _backend_folder(root, ruler_cfg, audio_hash) / gt.TRANSCRIPT_FILE
        except RuntimeError:
            ruler = None
    audio = (
        Path(args.audio).expanduser()
        if args.audio
        else resolve_audio_artifacts_root() / f"audio_staged_{catalog_id}" / f"{audio_hash}.wav"
    )
    drafts = resolve_state_home() / "gemini-finish" / catalog_id / audio_hash
    folder = _backend_folder(root, config, audio_hash)
    return Recording(audio_hash, catalog_id, config, folder, ruler, audio, drafts)


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def _current(rec: Recording) -> dict[str, Any]:
    if not rec.transcript.exists():
        raise FinishError(f"no Gemini transcript: {rec.transcript}")
    return load_json_utf8(rec.transcript)


def _pre_review(rec: Recording) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The steps before any review, and the transcript they make."""
    steps = dv.pre_review(dv.steps_of(_current(rec)))
    return steps, dv.derive(rec.folder, steps)


def _publish(
    rec: Recording, steps: list[dict[str, Any]], overrides: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Derive the transcript from its steps and check it; write it unless files are stand-ins."""
    transcript = dv.derive(rec.folder, steps, overrides)
    if "vad_segments" in transcript:
        cutting.verify(transcript)
    issues = validate_transcript_schema(transcript, canonical=True)
    if issues:
        raise FinishError("schema: " + "; ".join(issues[:5]))
    if overrides is None:
        gt.write_json(rec.transcript, transcript)
    return transcript


def _wav_seconds(path: Path) -> float:
    with wave.open(str(path), "rb") as handle:
        return handle.getnframes() / handle.getframerate()


def request_stretch(rec: Recording, start: int, length: int) -> tuple[str, str, dict[str, Any]]:
    """The answer for ``length`` seconds from ``start``: (relative path, SHA-256, answer).

    A stretch is sent once; its answer is kept in the folder and reused.
    """
    name = rec.request(start, length)
    path = rec.folder / name
    if path.exists():
        return name, gt.sha256_of(path), gt.read_response(path)
    if not rec.audio.is_file():
        raise FinishError(f"no staged audio: {rec.audio}")
    env = forward_host_env("GEMINI_API_KEY")
    if not env:
        raise FinishError("GEMINI_API_KEY is not set in this shell")
    vocabulary = Path(rec.config.vocabulary_file).resolve() if rec.config.vocabulary_file else None
    if vocabulary is not None and not vocabulary.is_file():
        # Docker would make an empty directory of a missing bind-mount source
        raise FinishError(f"no vocabulary file: {vocabulary}")
    rec.drafts.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=rec.drafts, prefix="request-") as tmp:
        work = Path(tmp)
        # the workflow names its output after the audio file, which must look like an audio hash
        stem = hashlib.sha256(f"{rec.audio_hash}:{start}:{length}".encode()).hexdigest()
        clip = work / f"{stem}.wav"
        out = work / "out"
        out.mkdir()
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
        argv = [
            "--output-dir",
            str(out),
            "--model",
            rec.config.model_name,
            "--language",
            rec.config.language,
        ]
        config_files: dict[Path, Path] = {}
        if vocabulary is not None:
            config_files[vocabulary] = GEMINI_CONTAINER_VOCABULARY_PATH
            argv += ["--vocabulary-file", str(GEMINI_CONTAINER_VOCABULARY_PATH)]
        argv += ["--audio", str(clip)]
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
        found = sorted(out.glob(f"*/{stem}/{gt.RESPONSE_FILE}"))
        if result.returncode != 0 or not found:
            raise FinishError(f"Gemini returned no transcript for {start}-{start + length} s")
        answer = gt.read_response(found[0])
    answer["clip"] = {"start": start, "length": length, "recording_audio_filepath": str(rec.audio)}
    digest = gt.store_response(path.parent, answer)
    return name, digest, answer


def handle_scan(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    data = _current(rec)
    meta = data["meta"]
    steps = dv.steps_of(data)
    ruler = load_json_utf8(rec.ruler) if rec.ruler and rec.ruler.exists() else None
    words = scanning.transcript_words(data)
    print(
        f"{rec.audio_hash[:8]} | {len(words)} words, {len(data['segments'])} segments | "
        f"duration {scanning.clock(float(meta.get('duration') or 0))} | "
        f"vocabulary terms {meta['generation_params'].get('vocabulary_terms')} | "
        f"steps: {' > '.join(step['step'] for step in steps)}"
    )
    if ruler is None:
        print("no ruler transcript: holes and thin stretches are not checked", file=sys.stderr)
    for f in scanning.scan(data, ruler):
        send = f" | send --start {f.request[0]} --length {f.request[1]}" if f.request else ""
        if send and f.kind == "tail":
            send += " --tail"
        print(f"  {f.kind:8} {scanning.clock(f.start)}-{scanning.clock(f.end)} {f.detail}{send}")
    return 0


def handle_fill(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    steps = dv.steps_of(_current(rec))
    if dv.pre_review(steps) != steps:
        raise FinishError("the transcript is reviewed; fills come before the review")
    full = dv.derive(rec.folder, steps)
    # everything that can be refused is refused before the stretch is sent and paid for
    if args.start < 0 or args.length <= 0 or args.drop_lead < 0 or args.drop_tail < 0:
        raise FinishError("--start, --drop-lead and --drop-tail are 0 or more, --length is above 0")
    end = min(args.start + args.length, float(full["meta"]["duration"]))
    try:
        splice.find_hole(full, args.start, end, tail=args.tail)
    except splice.SpliceError as exc:
        raise FinishError(str(exc)) from exc
    name, digest, answer = request_stretch(rec, args.start, args.length)
    clip = gt.transcript_from_response(answer, sha256=None)
    if args.show_seam:
        lo, hi = args.show_seam
        ours, theirs = splice.seam_words(full, clip, args.start, lo, hi)
        print("transcript:", " ".join(ours))
        print("clip:      ", " ".join(theirs))
    try:
        _, report = splice.fill_gap(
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
    step = {
        "step": "fill",
        "file": name,
        "sha256": digest,
        "start": args.start,
        "tail": args.tail,
        "drop_lead": args.drop_lead,
        "drop_tail": args.drop_tail,
        "seam_checked": args.seam_checked,
        "hole": [round(report.hole_start, 3), round(report.hole_end, 3)],
        "words": report.inserted,
        "at": _now(),
    }
    if args.apply:
        _publish(rec, steps + [step])
        print(f"written {rec.transcript}")
    else:
        print("dry run: add --apply to write it")
    return 0


def handle_replace(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    steps = dv.steps_of(_current(rec))
    if dv.pre_review(steps) != steps:
        raise FinishError("the transcript is reviewed; replacements come before the review")
    full = dv.derive(rec.folder, steps)
    # everything that can be refused is refused before the stretch is sent and paid for
    if args.start < 0 or args.length <= 0:
        raise FinishError("--start is 0 or more, --length is above 0")
    end = min(args.start + args.length, float(full["meta"]["duration"]))
    if not args.start < args.replace_from < args.replace_to < end:
        raise FinishError("--from and --to must lie inside the stretch, --from before --to")
    try:
        splice.replace_joins(full, args.replace_from, args.replace_to, args.start, end)
    except splice.SpliceError as exc:
        raise FinishError(str(exc)) from exc
    name, digest, answer = request_stretch(rec, args.start, args.length)
    clip = gt.transcript_from_response(answer, sha256=None)
    if args.show_seam:
        lo, hi = args.show_seam
        ours, theirs = splice.seam_words(full, clip, args.start, lo, hi)
        print("transcript:", " ".join(ours))
        print("clip:      ", " ".join(theirs))
    try:
        _, report = splice.replace_range(full, clip, args.start, args.replace_from, args.replace_to)
    except splice.SpliceError as exc:
        raise FinishError(str(exc)) from exc
    print("\n".join(report.lines()))
    step = {
        "step": "replace",
        "file": name,
        "sha256": digest,
        "start": args.start,
        "from": args.replace_from,
        "to": args.replace_to,
        "removed": report.removed,
        "words": report.inserted,
        "at": _now(),
    }
    if args.apply:
        _publish(rec, steps + [step])
        print(f"written {rec.transcript}")
    else:
        print("dry run: add --apply to write it")
    return 0


def handle_pieces(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    cuts = sorted(set(args.cuts))
    if not cuts or cuts[0] != 0:
        raise FinishError("the cuts start with 0")
    if not rec.audio.is_file():
        raise FinishError(f"no staged audio: {rec.audio}")
    duration = _wav_seconds(rec.audio)
    if cuts[-1] >= duration:
        raise FinishError(f"a cut at {cuts[-1]} s is past the recording's {duration:.0f} s")
    ends = cuts[1:] + [int(duration) + 1]
    pieces: list[dict[str, Any]] = []
    failed_in_a_row = 0
    for k, (start, end) in enumerate(zip(cuts, ends, strict=True)):
        got = None
        for _ in range(2):  # a failed piece is retried once
            try:
                got = request_stretch(rec, start, end - start)
                break
            except FinishError as exc:
                print(f"piece {k + 1}/{len(cuts)} from {start} s failed: {exc}", flush=True)
        if got is None:
            failed_in_a_row += 1
            if failed_in_a_row == 2:
                raise FinishError("two pieces in a row failed; stopping")
            continue
        failed_in_a_row = 0
        name, digest, answer = got
        print(f"piece {k + 1}/{len(cuts)} from {start} s: {len(answer['words'])} words", flush=True)
        end_s = round(min(end, duration), 3)
        pieces.append({"file": name, "sha256": digest, "start": start, "end": end_s})
    if len(pieces) != len(cuts):
        raise FinishError("not every piece came back; nothing joined")
    step = {
        "step": "pieces",
        "pieces": pieces,
        "duration": round(duration, 3),
        "audio_filepath": str(rec.audio),
        "at": _now(),
    }
    joined = dv.derive(rec.folder, [step])
    print(f"joined {joined['meta']['num_words']} words")
    if rec.transcript.exists():
        print("the recording has a transcript already: the answers are kept, nothing replaced")
    elif args.apply:
        _publish(rec, [step])
        print(f"written {rec.transcript}")
    else:
        print("dry run: add --apply to write it")
    return 0


def handle_review_prepare(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    _, source = _pre_review(rec)
    template_path = Path(args.brief_template or resolve_config_path().parent / BRIEF_TEMPLATE)
    if not template_path.exists():
        raise FinishError(f"no brief template: {template_path}")
    text = rv.numbered_text(source)
    rec.drafts.mkdir(parents=True, exist_ok=True)
    text_file = rec.drafts / "text.txt"
    atomic_write_text(text_file, text, encoding="utf-8")
    briefs = rv.render_briefs(
        template_path.read_text(encoding="utf-8"),
        text_file=str(text_file),
        segments=len(source["segments"]),
        size_kb=round(len(text.encode()) / 1024),
        vocabulary_file=str(rec.config.vocabulary_file or "(none)"),
        output_dir=str(rec.drafts),
        work_dir=str(rec.drafts / "scratch"),
    )
    for brief in briefs:
        path = rec.drafts / f"brief{'-' + brief.name if brief.name else ''}.md"
        atomic_write_text(path, brief.text, encoding="utf-8")
        print(f"{path} -> {rec.drafts / brief.output_name}")
    print(f"{len(briefs)} brief(s): give each to one reviewer, then run review-merge")
    return 0


def _answers(rec: Recording, source: dict[str, Any]) -> list[Path]:
    """The answer file of every brief the text was prepared with; all of them must be there."""
    size_kb = round(len(rv.numbered_text(source).encode()) / 1024)
    answers = [rec.drafts / name for name in rv.answer_names(size_kb)]
    missing = [p.name for p in answers if not p.exists()]
    if missing:
        raise FinishError(f"no reviewer answer {', '.join(missing)} in {rec.drafts}")
    return answers


def _load(path: Path, what: str) -> dict[str, Any]:
    if not path.is_file():
        raise FinishError(f"no {what}: {path}")
    return load_json_utf8(path)


def _print_check(result: rv.Applied, review: dict[str, Any]) -> None:
    print(
        f"replacements {len(review['replacements'])} | would apply {len(result.applied)} | "
        f"words changed {result.words_changed} | skipped {len(result.skipped)} | "
        f"unsure {len(review.get('unsure', []))}"
    )
    for item, why in result.skipped:
        print(f"  skipped ({why}): {json.dumps(item, ensure_ascii=False)[:200]}")


def _check_text(rec: Recording, source: dict[str, Any]) -> None:
    text_file = rec.drafts / "text.txt"
    if not text_file.exists() or text_file.read_text(encoding="utf-8") != rv.numbered_text(source):
        raise FinishError("the transcript is not the text the review was prepared from")


def handle_review_merge(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    _, source = _pre_review(rec)
    _check_text(rec, source)
    if rec.draft.exists() and not args.force:
        raise FinishError(f"{rec.draft} exists (it may hold your edits); --force replaces it")
    answers = _answers(rec, source)
    review = rv.merge_reviews([load_json_utf8(p) for p in answers])
    widened, rematched = rv.tidy(review, source)
    gt.write_json(rec.draft, review)
    print(
        f"merged {len(answers)} answer(s) into {rec.draft} | widened {widened} | re-matched {rematched}"
    )
    _print_check(rv.check_review(source, review), review)
    return 0


def handle_review_unsure(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    review = _load(rec.draft, "merged review")
    moved = rv.move_to_unsure(review, args.texts, args.note)
    gt.write_json(rec.draft, review)
    print(f"moved {moved} replacement(s) to unsure")
    _print_check(rv.check_review(_pre_review(rec)[1], review), review)
    return 0


def handle_apply(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    steps, source = _pre_review(rec)
    if not args.review:
        _check_text(rec, source)
    review = _load(Path(args.review) if args.review else rec.draft, "review")
    result = rv.check_review(source, review)
    if result.skipped:
        _print_check(result, review)
        raise FinishError("every replacement must apply; fix or remove the skipped ones")
    step: dict[str, Any] = {
        "step": "review",
        "file": gt.REVIEW_FILE,
        "sha256": hashlib.sha256(gt.dump(review)).hexdigest(),
        "text_sha256": dv.text_sha256(source),
        "replacements": len(result.applied),
        "words_changed": result.words_changed,
        "unsure": len(review.get("unsure", [])),
        "at": _now(),
    }
    if args.drop_repeat:
        if not re.fullmatch(r"\d+-\d+", args.drop_repeat):
            raise FinishError("--drop-repeat takes two segment numbers, as in 12-14")
        first, last = (int(x) for x in args.drop_repeat.split("-"))
        removed = cutting.repeat_block(source, first, last)  # numbers of the unreviewed text
        step["drop_repeat"] = [first, last]
        print(f"removing repeated segments {first}-{last}: {removed['words']} words")
    new_steps = steps + [step, {"step": "cut", **cutting.segmentation_params()}]
    transcript = _publish(rec, new_steps, overrides={gt.REVIEW_FILE: review})
    print(
        f"applied {len(result.applied)} replacements, {result.words_changed} words changed | "
        f"{transcript['meta']['num_words']} words in {len(transcript['vad_segments'])} regions | "
        f"unsure {len(review.get('unsure', []))}"
    )
    if args.dry_run:
        print("dry run: nothing written")
        return 0
    if rec.review.exists() and gt.sha256_of(rec.review) != step["sha256"]:
        gt.move_to_previous(rec.folder, [gt.REVIEW_FILE], gt.now_stamp())
    gt.write_json(rec.review, review)
    _publish(rec, new_steps)
    print(f"written {rec.transcript}")
    return 0


def handle_verify(args: argparse.Namespace) -> int:
    rec = resolve_recording(args)
    stored = _current(rec)
    steps = dv.steps_of(stored)
    if dv.derive(rec.folder, steps) != stored:
        raise FinishError("the transcript differs from what its steps make")
    print(f"{rec.audio_hash[:8]} rebuilds from its files: {' > '.join(s['step'] for s in steps)}")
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
            "The manual step after the pipeline stored a recording's Gemini answer: find "
            "gaps and send them to Gemini again, then apply a reviewed list of word "
            "replacements and cut the regions a transcript check needs. Answers are kept "
            "in the recording's transcript folder and never overwritten; transcript.json "
            "records the steps it was made by. See docs/gemini-finish.md."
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
        "--apply", action="store_true", help="Write the transcript (default: dry run)"
    )

    replace = step(
        "replace",
        "Send a stretch to Gemini again and put its words in place of a thin stretch",
        handle_replace,
    )
    replace.add_argument("--start", type=int, required=True, help="Second the stretch starts at")
    replace.add_argument("--length", type=int, required=True, help="Seconds to send")
    replace.add_argument(
        "--from",
        dest="replace_from",
        type=float,
        required=True,
        help="Second in the recording the replaced words start at",
    )
    replace.add_argument(
        "--to",
        dest="replace_to",
        type=float,
        required=True,
        help="Second in the recording the replaced words end at",
    )
    replace.add_argument(
        "--show-seam",
        type=float,
        nargs=2,
        metavar=("FROM", "TO"),
        help="Print both texts' words between these seconds",
    )
    replace.add_argument(
        "--apply", action="store_true", help="Write the transcript (default: dry run)"
    )

    pieces = step("pieces", "Send a recording in pieces and join them", handle_pieces)
    pieces.add_argument(
        "--cuts", type=int, nargs="+", required=True, help="Seconds each piece starts at, from 0"
    )
    pieces.add_argument(
        "--apply", action="store_true", help="Write the joined transcript when there is none"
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
    merge.add_argument("--force", action="store_true", help="Replace an existing merged review")

    unsure = step("review-unsure", "Move replacements to the unsure list", handle_review_unsure)
    unsure.add_argument("texts", nargs="+", help="The 'from' text of each replacement to move")
    unsure.add_argument("--note", default=None, help="Note for the moved items")

    apply = step("apply", "Apply the review and cut the transcript into regions", handle_apply)
    apply.add_argument("--review", default=None, help="Review file (default: the merged draft)")
    apply.add_argument(
        "--drop-repeat",
        default=None,
        metavar="A-B",
        help="Remove segments A to B, which repeat the words right before them",
    )
    apply.add_argument("--dry-run", action="store_true", help="Check only; write nothing")

    step("verify", "Rebuild the transcript from its files and compare", handle_verify)
    return parser


def _run(handler: Any, args: argparse.Namespace) -> int:
    """Run a step, reporting a refusal as one line instead of a traceback."""
    try:
        return int(handler(args))
    except (
        FinishError,
        rv.ReviewError,
        cutting.CutError,
        splice.SpliceError,
        dv.DerivationError,
        gt.ResponseError,
        BackendRuntimeUnavailableError,
    ) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
