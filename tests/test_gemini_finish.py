"""Tests for finishing a Gemini transcript (besedy/lib/gemini_finish, catalog gemini-finish)."""

from __future__ import annotations

import json
import wave
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from besedy.cli.catalog import build_parser
from besedy.commands.catalog import gemini_finish as command
from besedy.lib.data.transcript_conversion import normalize_segments
from besedy.lib.gemini_finish import cut as cutting
from besedy.lib.gemini_finish import derive as dv
from besedy.lib.gemini_finish import review as rv
from besedy.lib.gemini_finish import scan as scanning
from besedy.lib.gemini_finish import splice
from besedy.lib.validation.schema import validate_transcript_schema
from besedy.lib.workflow import gemini_transcript as gt
from besedy.lib.workflow.gemini_transcript import build_segments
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


def response(words: list[dict[str, Any]], duration: float) -> dict[str, Any]:
    return gt.build_response(
        model="gemini-transcribe-1",
        requested_at=datetime(2026, 12, 12, tzinfo=UTC),
        interaction_id="i",
        audio_filepath=f"/audio/{AUDIO_HASH}.wav",
        duration=duration,
        language="cs",
        language_code="cs-CZ",
        vocabulary_terms=None,
        vocabulary_sha256=None,
        usage={"total_tokens": 1},
        untimed_words=0,
        words=words,
    )


def shifted(words: list[dict[str, Any]], offset: float, length: float) -> list[dict[str, Any]]:
    return [
        {
            "word": w["word"],
            "start": round(w["start"] - offset, 3),
            "end": round(w["end"] - offset, 3),
        }
        for w in words
        if offset <= w["start"] and w["end"] <= offset + length
    ]


def sentence(n: int, tag: str) -> list[str]:
    return [f"{tag}{k}." if k % 8 == 7 else f"{tag}{k}" for k in range(n)]


# A recording of 200 s: speech 0-80 s and 140-200 s; the service left out 80-140 s.
BEFORE = timed(sentence(190, "a"), 4.0)  # ends at about 80 s
MISSING = timed(sentence(140, "m"), 82.0)  # 82-138 s
AFTER = timed(sentence(140, "z"), 142.0)  # 142-198 s
FULL = transcript(BEFORE + AFTER, 200.0)
RULER = transcript(BEFORE + MISSING + AFTER, 200.0)


def clip_of(words: list[dict[str, Any]], offset: float, length: float) -> dict[str, Any]:
    return transcript(shifted(words, offset, length), length)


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

    def test_a_hole_before_the_first_word_has_nothing_to_send(self):
        late = transcript(AFTER, 200.0)
        first = [f for f in scanning.scan(late, RULER) if f.kind == "hole"][0]
        assert first.start == 0 and first.request is None and "not fillable" in first.detail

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
        assert FULL["meta"]["num_words"] == len(BEFORE + AFTER)  # the input is not changed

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
        with pytest.raises(splice.SpliceError, match="already cut"):
            splice.find_hole({**FULL, "vad_segments": []}, 60.0, 160.0)

    def test_the_hole_is_known_before_the_clip_is_asked_for(self):
        a, b = splice.find_hole(FULL, 60.0, 160.0)
        assert a == pytest.approx(BEFORE[-1]["end"]) and b == pytest.approx(AFTER[0]["start"])
        with pytest.raises(splice.SpliceError, match="longest pause"):
            splice.find_hole(FULL, 10.0, 60.0)
        with pytest.raises(splice.SpliceError, match="end of the recording"):
            splice.find_hole(FULL, 300.0, 200.0)

    def test_dropping_more_words_than_came_back_leaves_none(self):
        clip = clip_of(BEFORE + MISSING + AFTER, 60.0, 100.0)
        with pytest.raises(splice.SpliceError, match="only 0 words"):
            splice.fill_gap(FULL, clip, 60.0, drop_tail=len(MISSING) + 5)
        with pytest.raises(splice.SpliceError, match="fewer than none"):
            splice.fill_gap(FULL, clip, 60.0, drop_lead=-1)


THIN = transcript(BEFORE + MISSING[::12] + AFTER, 200.0)  # a few scattered words left


class TestReplace:
    def test_replaces_the_scattered_words_between_the_joins(self):
        clip = clip_of(BEFORE + MISSING + AFTER, 60.0, 100.0)
        replaced, report = splice.replace_range(THIN, clip, 60.0, 81.0, 141.0)
        words = [w["word"] for s in replaced["segments"] for w in s["words"]]
        assert words == [w["word"] for w in BEFORE + MISSING + AFTER]
        assert report.removed == len(MISSING[::12]) and report.inserted == len(MISSING)
        assert report.join_before == BEFORE[-1]["word"] and report.join_after == AFTER[0]["word"]
        assert THIN["meta"]["num_words"] == len(BEFORE + MISSING[::12] + AFTER)  # unchanged

    def test_refuses_a_clip_that_does_not_line_up(self):
        late = [{**w, "start": w["start"] + 3, "end": w["end"] + 3} for w in BEFORE + MISSING]
        clip = clip_of(late + AFTER, 60.0, 100.0)
        with pytest.raises(splice.SpliceError, match="join before"):
            splice.replace_range(THIN, clip, 60.0, 81.0, 141.0)

    def test_the_stretch_must_lie_inside_the_clip(self):
        clip = clip_of(BEFORE + MISSING + AFTER, 60.0, 100.0)
        with pytest.raises(splice.SpliceError, match="inside the clip"):
            splice.replace_range(THIN, clip, 60.0, 50.0, 141.0)
        with pytest.raises(splice.SpliceError, match="start before it ends"):
            splice.replace_range(THIN, clip, 60.0, 141.0, 81.0)

    def test_refuses_a_cut_transcript(self):
        with pytest.raises(splice.SpliceError, match="already cut"):
            splice.replace_range({**THIN, "vad_segments": []}, THIN, 0.0, 1.0, 2.0)

    @staticmethod
    def _at(*pairs: tuple[str, float]) -> list[dict[str, Any]]:
        return [{"word": w, "start": t, "end": t + 0.2} for w, t in pairs]

    @staticmethod
    def _words_of(t: dict[str, Any]) -> list[str]:
        return [w["word"] for s in t["segments"] for w in s["words"]]

    def test_joins_are_the_matched_clip_words_even_when_they_drift(self):
        full = transcript(
            self._at(("x", 5), ("left", 10), ("old", 20), ("right", 30), ("y", 35)), 40
        )
        clip = transcript(
            self._at(("x", 5), ("left", 10.4), ("new", 20), ("right", 29.6), ("y", 35)), 40
        )
        replaced, _ = splice.replace_range(full, clip, 0.0, 15.0, 25.0)
        assert self._words_of(replaced) == ["x", "left", "new", "right", "y"]

    def test_a_word_right_after_the_join_is_kept(self):
        full = transcript(self._at(("left", 10), ("old", 20), ("right", 30)), 40)
        clip = transcript(self._at(("left", 10), ("keep", 10.25), ("new", 20), ("right", 30)), 40)
        replaced, _ = splice.replace_range(full, clip, 0.0, 10.2, 25.0)
        assert self._words_of(replaced) == ["left", "keep", "new", "right"]

    def test_refuses_a_clip_with_nothing_between_the_joins(self):
        full = transcript(self._at(("left", 10), ("old", 20), ("right", 30)), 40)
        clip = transcript(self._at(("left", 10), ("right", 30)), 40)
        with pytest.raises(splice.SpliceError, match="no words between the joins"):
            splice.replace_range(full, clip, 0.0, 15.0, 25.0)

    def test_the_joins_are_known_before_the_clip_is_asked_for(self):
        assert splice.replace_joins(THIN, 81.0, 141.0, 60.0, 160.0) == (
            len(BEFORE) - 1,
            len(BEFORE) + len(MISSING[::12]),
        )
        with pytest.raises(splice.SpliceError, match="before and after"):
            splice.replace_joins(THIN, 150.0, 199.5, 140.0, 200.0)
        with pytest.raises(splice.SpliceError, match="outside the clip"):
            splice.replace_joins(THIN, 81.0, 141.0, 85.0, 135.0)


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
            "word count differs and it is not a merge of split words",
        ]

    def test_merge_joins_split_words_with_their_span(self):
        doc = transcript(timed(["To", "je", "jsou", "náležitost,", "jo."], 1.0), 10.0)
        review = {
            "replacements": [
                {"segment": 0, "from": "jsou náležitost,", "to": "sounáležitost,", "why": ""}
            ],
            "unsure": [],
        }
        result = rv.apply_review(doc, review)
        assert not result.skipped and result.words_changed == 2
        words = doc["segments"][0]["words"]
        assert [w["word"] for w in words] == ["To", "je", "sounáležitost,", "jo."]
        assert words[2]["start"] == pytest.approx(1.8) and words[2]["end"] == pytest.approx(2.5)
        assert doc["segments"][0]["text"] == "To je sounáležitost, jo."
        assert doc["meta"]["num_words"] == 4

    def test_merge_must_keep_the_letters_and_name_its_segment(self):
        review = {
            "replacements": [
                {"segment": 0, "from": "pak tečka", "to": "domů", "why": ""},
                {"segment": "all", "from": "pak tečka", "to": "paktečka", "why": ""},
                {"segment": 0, "from": "– —", "to": "—", "why": ""},
            ],
            "unsure": [],
        }
        result = rv.check_review(self._doc(), review)
        assert [why for _, why in result.skipped] == [
            "word count differs and it is not a merge of split words",
            'a merge names its segment, not "all"',
            "word count differs and it is not a merge of split words",
        ]

    def test_a_word_only_written_with_punctuation_keeps_no_bare_entry(self):
        doc = transcript(timed(["To", "řekl", "Mahariši."], 1.0), 10.0)
        review = {
            "replacements": [{"segment": "all", "from": "Mahariši", "to": "Maháriši", "why": ""}],
            "unsure": [],
        }
        rv.tidy(review, doc)
        assert [x["from"] for x in review["replacements"]] == ["Mahariši."]
        assert not rv.check_review(doc, review).skipped

    def test_unsure_takes_the_punctuated_entries_along(self):
        review = {
            "replacements": [{"segment": "all", "from": "Mahariši", "to": "Maháriši", "why": ""}],
            "unsure": [],
        }
        rv.tidy(review, self._doc())
        assert rv.move_to_unsure(review, ["Mahariši"]) == 2
        assert review["replacements"] == []

    def test_answer_names_follow_the_briefs(self):
        assert rv.answer_names(10) == ["review.raw.json"]
        assert rv.answer_names(rv.MAX_PART_KB * 2 + 1) == [
            "review.part1.json",
            "review.part2.json",
            "review.part3.json",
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


def write_wav(path: Path, seconds: float) -> None:
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(b"\0\0" * int(16000 * seconds))


def read(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def store_answer(folder: Path, words: list[dict[str, Any]], duration: float) -> None:
    """What the pipeline leaves: the service's answer and the transcript built from it."""
    digest = gt.store_response(folder, response(words, duration))
    gt.write_json(
        folder / gt.TRANSCRIPT_FILE,
        gt.transcript_from_response(response(words, duration), sha256=digest),
    )


def store_request(
    rec: command.Recording, start: int, length: int, words: list[dict[str, Any]]
) -> None:
    """An answer for a stretch, as if it had been sent already (nothing goes to the service)."""
    answer = response(shifted(words, start, length), length)
    answer["clip"] = {"start": start, "length": length}
    gt.store_response((rec.folder / rec.request(start, length)).parent, answer)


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
        folder=tmp_path / "t" / AUDIO_HASH,
        ruler=tmp_path / "r" / "transcript.json",
        audio=tmp_path / "a.wav",
        drafts=tmp_path / "drafts",
    )
    rec.folder.mkdir(parents=True)
    store_answer(rec.folder, BEFORE + AFTER, 200.0)
    gt.write_json(rec.ruler, RULER)
    monkeypatch.setattr(command, "resolve_recording", lambda args: rec)
    monkeypatch.setattr(command, "resolve_config_path", lambda: tmp_path / "besedy.toml")
    (tmp_path / command.BRIEF_TEMPLATE).parent.mkdir()
    (tmp_path / command.BRIEF_TEMPLATE).write_text(TEMPLATE, encoding="utf-8")
    return rec


def run(*argv: str) -> int:
    args = build_parser().parse_args(["gemini-finish", *argv])
    return args.func(args)


ANSWER = {
    "replacements": [
        {"segment": 0, "from": "a0", "to": "A0", "why": "x"},
        {"segment": 0, "from": "a1", "to": "A1", "why": "guess"},
    ],
    "unsure": [],
}


class TestCommand:
    def test_fill_review_apply_and_verify(self, recording: command.Recording):
        answer_bytes = (recording.folder / gt.RESPONSE_FILE).read_bytes()
        assert run("scan", AUDIO_HASH) == 0
        store_request(recording, 60, 100, BEFORE + MISSING + AFTER)
        assert run("fill", AUDIO_HASH, "--start", "60", "--length", "100") == 0  # dry run
        assert read(recording.transcript)["meta"]["num_words"] == len(BEFORE + AFTER)
        assert run("fill", AUDIO_HASH, "--start", "60", "--length", "100", "--apply") == 0
        filled = read(recording.transcript)
        assert filled["meta"]["num_words"] == len(BEFORE + MISSING + AFTER)
        assert [s["step"] for s in filled["meta"]["derivation"]["steps"]] == ["response", "fill"]

        assert run("review-prepare", AUDIO_HASH) == 0
        assert (recording.drafts / "text.txt").exists()
        gt.write_json(recording.drafts / "review.raw.json", ANSWER)
        assert run("review-merge", AUDIO_HASH) == 0
        assert run("review-merge", AUDIO_HASH) == 1  # keeps the edited review unless forced
        assert run("review-unsure", AUDIO_HASH, "a1") == 0
        assert run("apply", AUDIO_HASH, "--dry-run") == 0
        assert not recording.review.exists()
        assert run("apply", AUDIO_HASH) == 0
        done = read(recording.transcript)
        assert done["vad_segments"] and done["segments"][0]["words"][0]["word"] == "A0"
        steps = done["meta"]["derivation"]["steps"]
        assert [s["step"] for s in steps] == ["response", "fill", "review", "cut"]
        assert steps[2]["unsure"] == 1 and steps[2]["sha256"] == gt.sha256_of(recording.review)
        assert run("verify", AUDIO_HASH) == 0

        assert run("apply", AUDIO_HASH) == 0  # again: made from the same files, same result
        assert read(recording.transcript)["segments"] == done["segments"]
        assert run("fill", AUDIO_HASH, "--start", "60", "--length", "100") == 1  # reviewed
        # the service's answer is never rewritten
        assert (recording.folder / gt.RESPONSE_FILE).read_bytes() == answer_bytes

    def test_verify_notices_a_changed_file(self, recording: command.Recording):
        assert run("verify", AUDIO_HASH) == 0
        path = recording.folder / gt.RESPONSE_FILE
        path.write_text(path.read_text(encoding="utf-8").replace("a0", "b0"), encoding="utf-8")
        assert run("verify", AUDIO_HASH) == 1
        with pytest.raises(dv.DerivationError, match="not the file"):
            dv.derive(recording.folder, dv.steps_of(read(recording.transcript)))

    def test_pieces_are_kept_and_joined(self, recording: command.Recording):
        write_wav(recording.audio, 200.0)
        everything = BEFORE + MISSING + AFTER
        store_request(recording, 0, 100, everything)
        store_request(recording, 100, 101, everything)
        recording.transcript.unlink()
        assert run("pieces", AUDIO_HASH, "--cuts", "0", "100", "--apply") == 0
        joined = read(recording.transcript)
        assert joined["meta"]["num_words"] == len(everything)
        assert joined["meta"]["derivation"]["steps"][0]["step"] == "pieces"
        assert run("verify", AUDIO_HASH) == 0

    def test_pieces_need_cuts_inside_the_recording(self, recording: command.Recording, capsys):
        assert run("pieces", AUDIO_HASH, "--cuts", "0", "100") == 1  # no staged audio
        write_wav(recording.audio, 200.0)
        assert run("pieces", AUDIO_HASH, "--cuts", "0", "250") == 1
        assert "past the recording" in capsys.readouterr().err
        assert not (recording.folder / gt.REQUESTS_DIR).exists()

    def test_fill_is_refused_before_anything_is_sent(
        self, recording: command.Recording, monkeypatch, capsys
    ):
        sent: list[Any] = []
        monkeypatch.setattr(command, "request_stretch", lambda *a: sent.append(a))
        assert run("fill", AUDIO_HASH, "--start", "10", "--length", "50") == 1
        assert run("fill", AUDIO_HASH, "--start", "500", "--length", "50") == 1
        assert run("fill", AUDIO_HASH, "--start", "60", "--length", "0") == 1
        assert sent == []
        assert "longest pause" in capsys.readouterr().err

    def test_replace_is_kept_and_replayed(self, recording: command.Recording):
        store_request(recording, 60, 100, BEFORE + MISSING + AFTER)
        argv = ("--start", "60", "--length", "100", "--from", "81", "--to", "141")
        assert run("replace", AUDIO_HASH, *argv) == 0  # dry run
        assert read(recording.transcript)["meta"]["num_words"] == len(BEFORE + AFTER)
        assert run("replace", AUDIO_HASH, *argv, "--apply") == 0
        replaced = read(recording.transcript)
        assert replaced["meta"]["num_words"] == len(BEFORE + MISSING + AFTER)
        steps = replaced["meta"]["derivation"]["steps"]
        assert [s["step"] for s in steps] == ["response", "replace"]
        assert steps[1]["from"] == 81 and steps[1]["to"] == 141
        assert run("verify", AUDIO_HASH) == 0

    def test_replace_is_refused_before_anything_is_sent(
        self, recording: command.Recording, monkeypatch, capsys
    ):
        sent: list[Any] = []
        monkeypatch.setattr(command, "request_stretch", lambda *a: sent.append(a))
        base = ("--start", "60", "--length", "100")
        assert run("replace", AUDIO_HASH, *base, "--from", "50", "--to", "141") == 1
        assert run("replace", AUDIO_HASH, *base, "--from", "141", "--to", "81") == 1
        assert (
            run(
                "replace",
                AUDIO_HASH,
                "--start",
                "60",
                "--length",
                "0",
                "--from",
                "61",
                "--to",
                "62",
            )
            == 1
        )
        no_join_after = ("--start", "140", "--length", "60", "--from", "150", "--to", "199.5")
        assert run("replace", AUDIO_HASH, *no_join_after) == 1
        # both joins exist (about 80 and 142 s) but lie outside the 95-125 s clip
        joins_outside = ("--start", "95", "--length", "30", "--from", "100", "--to", "120")
        assert run("replace", AUDIO_HASH, *joins_outside) == 1
        assert sent == []
        err = capsys.readouterr().err
        assert "inside the stretch" in err and "before and after the stretch" in err
        assert "outside the clip" in err

    def test_scan_names_the_tail_flag(self, recording: command.Recording, capsys):
        short = transcript(BEFORE, 200.0)
        short["meta"]["derivation"] = read(recording.transcript)["meta"]["derivation"]
        gt.write_json(recording.transcript, short)
        assert run("scan", AUDIO_HASH) == 0
        assert "--tail" in capsys.readouterr().out

    def test_merge_needs_every_part(self, recording: command.Recording, monkeypatch, capsys):
        monkeypatch.setattr(rv, "MAX_PART_KB", 1)
        assert run("review-prepare", AUDIO_HASH) == 0
        names = sorted(p.name for p in recording.drafts.glob("brief-part*.md"))
        assert len(names) >= 2
        gt.write_json(recording.drafts / "review.raw.json", ANSWER)  # from an earlier, shorter text
        gt.write_json(recording.drafts / "review.part1.json", ANSWER)
        assert run("review-merge", AUDIO_HASH) == 1
        assert "review.part2.json" in capsys.readouterr().err

    def test_missing_files_and_bad_flags_are_one_line(self, recording: command.Recording, capsys):
        assert run("review-unsure", AUDIO_HASH, "a1") == 1
        assert run("review-prepare", AUDIO_HASH) == 0
        assert run("apply", AUDIO_HASH, "--review", str(recording.drafts / "none.json")) == 1
        gt.write_json(recording.draft, {"replacements": [], "unsure": []})
        assert run("apply", AUDIO_HASH, "--drop-repeat", "x") == 1
        assert "--drop-repeat takes" in capsys.readouterr().err

    def test_steps_out_of_order_are_refused(self, recording: command.Recording):
        steps = dv.steps_of(read(recording.transcript))
        cut = {"step": "cut", **cutting.segmentation_params()}
        with pytest.raises(dv.DerivationError, match="come last"):
            dv.derive(recording.folder, steps + [cut, cut])
        with pytest.raises(dv.DerivationError, match="expected form"):
            dv.derive(recording.folder, [{"step": "response"}])

    def test_apply_refuses_a_review_that_does_not_fit(self, recording: command.Recording):
        assert run("review-prepare", AUDIO_HASH) == 0
        gt.write_json(
            recording.draft,
            {"replacements": [{"segment": 0, "from": "nic", "to": "x", "why": ""}], "unsure": []},
        )
        assert run("apply", AUDIO_HASH) == 1
        assert "vad_segments" not in read(recording.transcript)

    def test_review_text_must_match(self, recording: command.Recording):
        assert run("review-prepare", AUDIO_HASH) == 0
        (recording.drafts / "text.txt").write_text("other\n", encoding="utf-8")
        gt.write_json(recording.draft, {"replacements": [], "unsure": []})
        assert run("apply", AUDIO_HASH) == 1


class TestKeepPrevious:
    def test_a_transcript_joined_from_pieces_is_kept_too(self, tmp_path: Path):
        gt.write_json(tmp_path / gt.TRANSCRIPT_FILE, FULL)
        gt.write_json(tmp_path / gt.REVIEW_FILE, {"replacements": [], "unsure": []})
        gt.keep_previous(tmp_path)
        kept = sorted(p.name.split("-")[0] for p in (tmp_path / gt.PREVIOUS_DIR).iterdir())
        assert kept == ["review", "transcript"]
        assert not (tmp_path / gt.TRANSCRIPT_FILE).exists()

    def test_nothing_moves_when_a_kept_file_is_in_the_way(self, tmp_path: Path):
        store_answer(tmp_path, BEFORE, 100.0)
        previous = tmp_path / gt.PREVIOUS_DIR
        previous.mkdir()
        (previous / "transcript-20261212T000000Z.json").write_text("{}", encoding="utf-8")
        with pytest.raises(gt.ResponseError, match="not replacing"):
            gt.keep_previous(tmp_path)
        assert (tmp_path / gt.RESPONSE_FILE).exists() and (tmp_path / gt.TRANSCRIPT_FILE).exists()
        assert len(list(previous.iterdir())) == 1
