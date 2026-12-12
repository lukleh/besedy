"""Tests for finishing a Gemini transcript (besedy/lib/gemini_finish, catalog gemini-finish)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from besedy.cli.catalog import build_parser
from besedy.commands.catalog import gemini_finish as command
from besedy.lib.data.transcript_conversion import normalize_segments
from besedy.lib.gemini_finish import cut as cutting
from besedy.lib.gemini_finish import review as rv
from besedy.lib.gemini_finish import scan as scanning
from besedy.lib.gemini_finish import splice
from besedy.lib.validation.schema import validate_transcript_schema
from besedy.lib.workflow.gemini_segments import build_segments
from tests.helpers.workflows import make_workflow_config

AUDIO_HASH = "e" * 64


def timed(texts: list[str], start: float, step: float = 0.4) -> list[dict[str, Any]]:
    return [
        {"word": t, "start": round(start + k * step, 3), "end": round(start + k * step + 0.3, 3)}
        for k, t in enumerate(texts)
    ]


def transcript(words: list[dict[str, Any]], duration: float) -> dict[str, Any]:
    segments, text, total = normalize_segments(build_segments(words), confidence_field="confidence")
    return {
        "meta": {
            "backend": "gemini-transcribe",
            "model": "gemini-transcribe-1",
            "audio_filepath": f"/audio/{AUDIO_HASH}.wav",
            "duration": duration,
            "num_segments": len(segments),
            "num_words": total,
            "transcript_text": text,
            "generation_params": {"language": "cs"},
        },
        "segments": segments,
    }


def sentence(n: int, tag: str) -> list[str]:
    return [f"{tag}{k}." if k % 8 == 7 else f"{tag}{k}" for k in range(n)]


# A recording of 200 s: speech 0-80 s and 140-200 s; the service left out 80-140 s.
BEFORE = timed(sentence(190, "a"), 4.0)  # ends at about 80 s
MISSING = timed(sentence(140, "m"), 82.0)  # 82-138 s
AFTER = timed(sentence(140, "z"), 142.0)  # 142-198 s
FULL = transcript(BEFORE + AFTER, 200.0)
RULER = transcript(BEFORE + MISSING + AFTER, 200.0)


def clip_of(words: list[dict[str, Any]], offset: float, length: float) -> dict[str, Any]:
    inside = [
        {
            "word": w["word"],
            "start": round(w["start"] - offset, 3),
            "end": round(w["end"] - offset, 3),
        }
        for w in words
        if offset <= w["start"] and w["end"] <= offset + length
    ]
    return transcript(inside, length)


class TestScan:
    def test_hole_where_the_ruler_has_speech(self):
        found = scanning.scan(FULL, RULER)
        holes = [f for f in found if f.kind == "hole"]
        assert len(holes) == 1
        assert holes[0].start == pytest.approx(BEFORE[-1]["end"])
        assert holes[0].request is not None
        start, length = holes[0].request
        assert start <= 60 and start + length >= 162

    def test_pause_where_the_ruler_is_quiet_too(self):
        found = scanning.scan(FULL, FULL)
        assert [f.kind for f in found if f.kind in ("hole", "pause")] == ["pause"]

    def test_without_a_ruler_only_pauses(self):
        assert [f.kind for f in scanning.scan(FULL, None) if f.kind in ("hole", "pause")] == [
            "pause"
        ]

    def test_thin_window(self):
        sparse = transcript(BEFORE[::4] + AFTER, 200.0)
        thin = [f for f in scanning.scan(sparse, RULER) if f.kind == "thin"]
        assert thin and thin[0].start == 0

    def test_repeat_and_burst(self):
        loop = timed(sentence(30, "r"), 100.0) + timed(sentence(30, "r"), 113.0)
        burst = timed(sentence(60, "q"), 130.0, step=0.04)
        found = scanning.scan(transcript(BEFORE + loop + burst, 200.0), None)
        kinds = {f.kind for f in found}
        assert {"repeat", "burst"} <= kinds


class TestFill:
    def test_fills_the_hole_and_keeps_every_word(self):
        clip = clip_of(BEFORE + MISSING + AFTER, 60.0, 100.0)
        filled, report = splice.fill_gap(FULL, clip, 60.0)
        words = [w["word"] for s in filled["segments"] for w in s["words"]]
        assert words == [w["word"] for w in BEFORE + MISSING + AFTER]
        assert report.inserted == len(MISSING) and report.seams_agree
        assert filled["meta"]["num_words"] == len(words)
        assert filled["meta"]["filled_holes"][0]["words"] == len(MISSING)
        assert FULL["meta"].get("filled_holes") is None  # the input is not changed

    def test_refuses_when_the_seams_disagree(self):
        other = timed(sentence(400, "x"), 0.0, step=0.4)
        clip = clip_of(other[:150] + MISSING + other[-150:], 60.0, 100.0)
        with pytest.raises(splice.SpliceError, match="disagree") as caught:
            splice.fill_gap(FULL, clip, 60.0)
        assert caught.value.report is not None
        filled, _ = splice.fill_gap(FULL, clip, 60.0, seam_checked=True)
        assert filled["meta"]["num_words"] > FULL["meta"]["num_words"]

    def test_refuses_a_thin_answer(self):
        clip = clip_of(BEFORE + MISSING[:5] + AFTER, 60.0, 100.0)
        with pytest.raises(splice.SpliceError, match="thin"):
            splice.fill_gap(FULL, clip, 60.0)

    def test_refuses_a_cut_transcript(self):
        with pytest.raises(splice.SpliceError, match="already cut"):
            splice.fill_gap({**FULL, "vad_segments": []}, FULL, 0.0)


class TestStitch:
    def test_pieces_join_in_place(self):
        everything = BEFORE + MISSING + AFTER
        a, b = clip_of(everything, 0.0, 100.0), clip_of(everything, 100.0, 100.0)
        a["meta"]["generation_params"]["usage"] = {"total_tokens": 5}
        b["meta"]["generation_params"]["usage"] = {"total_tokens": 7}
        joined = splice.stitch(
            [(0.0, 100.0, a), (100.0, 200.0, b)], duration=200.0, audio_filepath="x.wav"
        )
        assert [w["word"] for s in joined["segments"] for w in s["words"]] == [
            w["word"] for w in everything
        ]
        assert joined["meta"]["generation_params"]["usage"] == {"total_tokens": 12}
        assert [p["start"] for p in joined["meta"]["assembled_from_pieces"]] == [0.0, 100.0]


TEMPLATE = "Read @TEXT_FILE@. @SCOPE@ Vocabulary: @VOCABULARY_FILE@. Write @OUTPUT_FILE@. Scratch: @WORK_DIR@.\n"


class TestReview:
    def test_one_brief_for_a_short_text(self):
        briefs = rv.render_briefs(
            TEMPLATE,
            text_file="t.txt",
            segments=10,
            size_kb=20,
            vocabulary_file="v.txt",
            output_dir="out",
            work_dir="w",
        )
        assert len(briefs) == 1 and briefs[0].output_name == "review.raw.json"
        assert "@" not in briefs[0].text and "out/review.raw.json" in briefs[0].text

    def test_parts_for_a_long_text(self):
        briefs = rv.render_briefs(
            TEMPLATE,
            text_file="t.txt",
            segments=900,
            size_kb=400,
            vocabulary_file="v.txt",
            output_dir="out",
            work_dir="w",
        )
        assert [b.output_name for b in briefs] == [
            "review.part1.json",
            "review.part2.json",
            "review.part3.json",
        ]
        assert "segments 300 to 599" in briefs[1].text

    def test_template_needs_every_marker(self):
        with pytest.raises(rv.ReviewError, match="@OUTPUT_FILE@"):
            rv.render_briefs(
                "Read @TEXT_FILE@ @SCOPE@ @VOCABULARY_FILE@ @WORK_DIR@",
                text_file="t",
                segments=1,
                size_kb=1,
                vocabulary_file="v",
                output_dir="o",
                work_dir="w",
            )

    def _doc(self) -> dict[str, Any]:
        return transcript(
            timed(["Mahariši", "řekl", "Mahariši,", "pak", "tečka", "domů."], 1.0), 10.0
        )

    def test_merge_tidy_and_apply(self):
        doc = self._doc()
        parts = [
            {
                "replacements": [
                    {"segment": "all", "from": "Mahariši", "to": "Maháriši", "why": "name"}
                ],
                "unsure": [],
            },
            {
                "replacements": [
                    {"segment": "all", "from": "Mahariši", "to": "Maháriši", "why": "name"},
                    {"segment": 0, "from": "tečka", "to": "teďka", "why": "misheard"},
                ],
                "unsure": [{"segment": 0, "text": "domů.", "note": "?"}],
            },
        ]
        review = rv.merge_reviews(parts)
        assert len(review["replacements"]) == 2
        widened, _ = rv.tidy(review, doc)
        assert widened == 1  # "Mahariši," gets its own entry
        assert review["replacements"][0]["segment"] == 0  # segment entries come first
        result = rv.apply_review(doc, review)
        assert not result.skipped and result.words_changed == 3
        assert doc["segments"][0]["text"] == "Maháriši řekl Maháriši, pak teďka domů."
        assert doc["meta"]["transcript_text"] == doc["segments"][0]["text"]

    def test_rematch_punctuation(self):
        doc = self._doc()
        review = {
            "replacements": [{"segment": 0, "from": "domů", "to": "doma", "why": ""}],
            "unsure": [],
        }
        rv.tidy(review, doc)
        assert (
            review["replacements"][0]["from"] == "domů."
            and review["replacements"][0]["to"] == "doma."
        )

    def test_skips_what_does_not_fit(self):
        review = {
            "replacements": [
                {"segment": 0, "from": "nic", "to": "něco", "why": ""},
                {"segment": 0, "from": "pak", "to": "pak tedy", "why": ""},
            ],
            "unsure": [],
        }
        result = rv.check_review(self._doc(), review)
        assert [why for _, why in result.skipped] == [
            "not found",
            "word count differs or nothing changes",
        ]

    def test_move_to_unsure(self):
        review = {
            "replacements": [{"segment": 0, "from": "pak", "to": "tak", "why": "guess"}],
            "unsure": [],
        }
        assert rv.move_to_unsure(review, ["pak"]) == 1
        assert review["replacements"] == [] and "tak" in review["unsure"][0]["note"]
        with pytest.raises(rv.ReviewError):
            rv.move_to_unsure(review, ["pak"])


class TestCut:
    def test_regions_hold_every_word(self):
        doc = json.loads(json.dumps(transcript(BEFORE + MISSING + AFTER, 200.0)))
        summary = cutting.cut(doc)
        checked = cutting.verify(doc)
        assert summary["words"] == len(BEFORE + MISSING + AFTER)
        assert summary["audio_max"] <= cutting.MAX_AUDIO
        assert checked["span_audio_max"] <= 30.01
        assert validate_transcript_schema(doc, canonical=True) == []

    def test_repeat_block(self):
        words = timed(sentence(16, "a"), 1.0) + timed(
            sentence(8, "a")[8:] + sentence(16, "a")[8:], 20.0
        )
        doc = transcript(words, 40.0)
        texts = [s["text"] for s in doc["segments"]]
        assert texts[1] == texts[2]
        info = cutting.repeat_block(doc, 2, 2)
        assert info["words"] == 8
        with pytest.raises(cutting.CutError):
            cutting.repeat_block(doc, 1, 1)


@pytest.fixture
def recording(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> command.Recording:
    config = make_workflow_config(
        workflow_id="gemini-transcribe",
        workflow_label="gemini-transcribe",
        model_name="gemini-transcribe-1",
        language="cs",
        vad_model=None,
    )
    rec = command.Recording(
        audio_hash=AUDIO_HASH,
        catalog_id="20250101_000000",
        config=config,
        transcript=tmp_path / "t" / "transcript.json",
        ruler=tmp_path / "r" / "transcript.json",
        audio=tmp_path / "a.wav",
        work=tmp_path / "work",
    )
    command._write(rec.transcript, transcript(BEFORE + MISSING + AFTER, 200.0))
    command._write(rec.ruler, RULER)
    monkeypatch.setattr(command, "resolve_recording", lambda args: rec)
    monkeypatch.setattr(command, "resolve_config_path", lambda: tmp_path / "besedy.toml")
    (tmp_path / command.BRIEF_TEMPLATE).parent.mkdir()
    (tmp_path / command.BRIEF_TEMPLATE).write_text(TEMPLATE, encoding="utf-8")
    return rec


def run(*argv: str) -> int:
    args = build_parser().parse_args(["gemini-finish", *argv])
    return args.func(args)


class TestCommand:
    def test_review_and_apply(self, recording: command.Recording):
        assert run("scan", AUDIO_HASH) == 0
        assert recording.original.exists()
        assert run("review-prepare", AUDIO_HASH) == 0
        assert (recording.review_dir / "text.txt").exists()
        answer = {
            "replacements": [
                {"segment": 0, "from": "a0", "to": "A0", "why": "x"},
                {"segment": 0, "from": "a1", "to": "A1", "why": "guess"},
            ],
            "unsure": [],
        }
        command._write(recording.review_dir / "review.raw.json", answer)
        assert run("review-merge", AUDIO_HASH) == 0
        assert run("review-merge", AUDIO_HASH) == 1  # keeps the edited review unless forced
        assert run("review-unsure", AUDIO_HASH, "a1") == 0
        assert run("apply", AUDIO_HASH, "--dry-run") == 0
        assert "vad_segments" not in json.loads(recording.transcript.read_text(encoding="utf-8"))
        assert run("apply", AUDIO_HASH) == 0
        done = json.loads(recording.transcript.read_text(encoding="utf-8"))
        assert done["vad_segments"] and done["segments"][0]["words"][0]["word"] == "A0"
        assert done["meta"]["generation_params"]["review"]["unsure"] == 1
        assert recording.before_review.exists()
        assert run("apply", AUDIO_HASH) == 0  # again, from the copy before the review
        again = json.loads(recording.transcript.read_text(encoding="utf-8"))
        assert again["segments"] == done["segments"]
        assert run("fill", AUDIO_HASH, "--start", "60", "--length", "100") == 1  # no audio here

    def test_apply_refuses_a_review_that_does_not_fit(self, recording: command.Recording):
        command._write(
            recording.review,
            {"replacements": [{"segment": 0, "from": "nic", "to": "x", "why": ""}], "unsure": []},
        )
        assert run("apply", AUDIO_HASH) == 1
        assert "vad_segments" not in json.loads(recording.transcript.read_text(encoding="utf-8"))

    def test_review_text_must_match(self, recording: command.Recording):
        assert run("review-prepare", AUDIO_HASH) == 0
        command._write(recording.transcript, FULL)
        command._write(recording.review, {"replacements": [], "unsure": []})
        assert run("apply", AUDIO_HASH) == 1
