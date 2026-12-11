"""Regenerate contracts/correction-segmentation.json from its hand-designed cases.

Each case states the rule it exercises. Expected outputs come from the Python
reference (besedy/lib/correction_segmentation.py) and are asserted case by case,
independently, in tests/test_correction_segmentation.py. Review the diff of the
contract after every run: a changed expectation is a changed segmentation.

Usage: uv run python scripts/generate_correction_segmentation_contract.py [REAL_CASE_JSON]

The ``production_timing`` case is region and word timing from a production
transcript with placeholder words. Without REAL_CASE_JSON it is kept from the
current contract.
"""

import json
import sys
from pathlib import Path

from besedy.lib import correction_segmentation as cs

CONTRACT_PATH = Path(__file__).resolve().parents[1] / "contracts" / "correction-segmentation.json"

SR = cs.SAMPLE_RATE


def s(seconds):
    return int(round(seconds * SR))


def transcript(regions, segments):
    return {
        "meta": {
            "generation_params": {
                "transcription_options": {
                    "clip_timestamps": [{"start": s(a), "end": s(b)} for a, b in regions]
                }
            }
        },
        "segments": segments,
    }


def seg(text, words):
    return {"text": text, "words": [{"word": w, "start": a, "end": b} for w, a, b in words]}


def runs(spec, start=0.0):
    """Regions from [(speech_s, gap_after_s), ...] starting at `start`."""
    out, t = [], start
    for speech, gap in spec:
        out.append((t, t + speech))
        t += speech + gap
    return out


cases = []


def case(name, why, regions, segments):
    cases.append({"name": name, "why": why, "transcript": transcript(regions, segments)})


case(
    "single_region",
    "One region is one chunk and one span holding the whole segment text.",
    [(1.0, 6.0)],
    [
        seg(
            "Dobrý den, vítám vás.",
            [("Dobrý", 1.1, 1.5), ("den,", 1.5, 2.0), ("vítám", 2.2, 2.9), ("vás.", 3.0, 3.6)],
        )
    ],
)

case(
    "chunk_packing",
    "Regions pack into one chunk while their speech totals at most 30 s; the fourth 10 s region starts a new chunk.",
    runs([(10.0, 0.0), (10.0, 0.0), (10.0, 0.0), (10.0, 0.0)]),
    [
        seg("Jedna dva tři.", [("Jedna", 1.0, 2.0), ("dva", 12.0, 13.0), ("tři.", 25.0, 26.0)]),
        seg("Čtyři.", [("Čtyři.", 31.0, 32.0)]),
    ],
)

case(
    "split_at_one_second_gap",
    "Inside a chunk, a 0.5 s pause does not split and a pause of exactly 1 s does.",
    runs([(4.0, 0.5), (4.0, 1.0), (4.0, 0.0)]),
    [
        seg(
            "První věta. Druhá věta.",
            [
                ("První", 0.5, 1.0),
                ("věta.", 5.0, 6.0),
                ("Druhá", 10.0, 10.5),
                ("věta.", 11.0, 12.0),
            ],
        )
    ],
)

case(
    "long_pause_inside_chunk",
    "Speech on both sides of a 325 s pause shares one chunk but becomes two spans.",
    [(100.0, 106.0), (431.0, 451.0)],
    [
        seg(
            "Tady to končí. A tady začíná.",
            [
                ("Tady", 100.5, 101.0),
                ("to", 101.0, 101.3),
                ("končí.", 101.3, 102.0),
                ("A", 432.0, 432.2),
                ("tady", 432.2, 432.6),
                ("začíná.", 432.6, 433.4),
            ],
        )
    ],
)

case(
    "split_long_run_prefers_parts_within_30s",
    "Of two wide pauses, the run over 30 s is cut at the one that leaves both parts within 30 s.",
    runs([(2.0, 0.95)] + [(2.0, 0.5)] * 5 + [(2.0, 0.9)] + [(2.0, 0.5)] * 6 + [(2.0, 0.0)]),
    [seg("Slovo.", [("Slovo.", 0.2, 0.8)])],
)

case(
    "split_long_run_at_widest_gap",
    "Pauses under 1 s never split, so a run over 30 s is split at its widest pause, recursively.",
    runs([(2.0, 0.9)] * 6 + [(2.0, 0.95)] + [(2.0, 0.9)] * 6 + [(2.0, 0.0)]),
    [seg("Slovo.", [("Slovo.", 0.2, 0.8)])],
)

case(
    "split_long_run_equal_gaps_splits_evenly",
    "With all pauses equal, the run over 30 s is split into the most even parts instead of peeling off one region.",
    runs([(2.5, 0.8)] * 11 + [(2.5, 0.0)]),
    [seg("Slovo.", [("Slovo.", 0.2, 0.8)])],
)

case(
    "merge_short_across_shorter_gap",
    "A 0.8 s span joins the neighbour across the shorter pause (1.5 s before, 3 s after).",
    runs([(10.0, 1.5), (0.8, 3.0), (10.0, 0.0)]),
    [
        seg(
            "Tak jsme šli. A pak domů.",
            [
                ("Tak", 1.0, 1.4),
                ("jsme", 1.4, 1.8),
                ("šli.", 1.8, 2.4),
                ("A", 11.6, 12.2),
                ("pak", 16.0, 16.5),
                ("domů.", 16.5, 17.2),
            ],
        )
    ],
)

case(
    "merge_short_tie_prefers_previous",
    "With equal pauses on both sides, a short span joins the previous span.",
    runs([(10.0, 2.0), (0.8, 2.0), (10.0, 0.0)]),
    [seg("Ano.", [("Ano.", 12.1, 12.6)])],
)

case(
    "merge_short_refused_over_30s",
    "A short span stays alone when joining its only neighbour would pass 30 s.",
    runs([(28.5, 1.2), (0.9, 0.0)]),
    [seg("Dlouhá řeč. No.", [("Dlouhá", 1.0, 1.5), ("řeč.", 27.0, 28.0), ("No.", 29.8, 30.4)])],
)

case(
    "merge_short_falls_back_to_other_neighbour",
    "If the closer neighbour would pass 30 s, the short span joins the farther one.",
    runs([(2.2, 0.8)] * 9 + [(2.2, 1.1), (0.9, 1.6), (5.0, 0.0)]),
    [
        seg(
            "Dlouhá řeč. Tak. Konec.",
            [
                ("Dlouhá", 0.5, 1.0),
                ("řeč.", 28.0, 28.8),
                ("Tak.", 30.4, 31.0),
                ("Konec.", 33.5, 34.5),
            ],
        )
    ],
)

case(
    "short_spans_merge_repeatedly",
    "Several short spans in a row merge until each is at least 2 s or cannot grow.",
    runs([(0.5, 1.2), (0.5, 1.2), (0.5, 1.2), (6.0, 0.0)]),
    [
        seg(
            "A. B. C. Dlouhá věta.",
            [
                ("A.", 0.1, 0.4),
                ("B.", 1.8, 2.1),
                ("C.", 3.5, 3.8),
                ("Dlouhá", 5.0, 6.0),
                ("věta.", 6.0, 7.0),
            ],
        )
    ],
)

case(
    "word_in_removed_silence_goes_to_nearest_region",
    "A word whose midpoint lies in the pause between regions belongs to the nearest region.",
    runs([(5.0, 4.0), (5.0, 0.0)]),
    [
        seg(
            "Před pauzou. Hned po.",
            [("Před", 0.5, 1.0), ("pauzou.", 4.8, 5.6), ("Hned", 8.6, 9.2), ("po.", 9.5, 10.0)],
        )
    ],
)

case(
    "text_keeps_hyphen_spacing",
    "Span text is cut from the segment text, so 'ex-kidlo' keeps its spelling instead of the words joined by spaces.",
    [(0.0, 5.0)],
    [
        seg(
            "Já chci říkat ex-kidlo.",
            [
                ("Já", 0.1, 0.3),
                ("chci", 0.3, 0.6),
                ("říkat", 0.6, 1.0),
                ("ex", 1.0, 1.2),
                ("-kidlo.", 1.2, 1.8),
            ],
        )
    ],
)

case(
    "text_cut_at_first_word_of_each_span",
    "Leading punctuation goes with the first span; each later span starts at its first word.",
    runs([(4.0, 2.0), (4.0, 0.0)]),
    [
        seg(
            "„Pojď sem,“ řekl. Pak odešel.",
            [
                ("„Pojď", 0.2, 0.6),
                ("sem,“", 0.6, 1.0),
                ("řekl.", 1.2, 1.8),
                ("Pak", 6.2, 6.6),
                ("odešel.", 6.6, 7.4),
            ],
        )
    ],
)

case(
    "words_not_found_fall_back_to_joined_words",
    "When the words cannot be found in the segment text in order, each span gets its words joined by spaces.",
    runs([(4.0, 2.0), (4.0, 0.0)]),
    [
        seg(
            "Úplně jiný text.",
            [("Tady", 0.5, 1.0), ("je", 1.0, 1.3), ("něco", 6.5, 7.0), ("jiného.", 7.0, 7.6)],
        )
    ],
)

case(
    "text_without_words_goes_to_first_span",
    "A segment with text but no words puts its text into the chunk's first span.",
    runs([(4.0, 2.0), (4.0, 0.0)]),
    [seg("Bez časů slov.", [])],
)

case(
    "empty_segment",
    "A segment with no text and no words gives spans with empty text.",
    runs([(4.0, 2.0), (4.0, 0.0)]),
    [seg("", [])],
)

case(
    "two_chunks_spans_never_cross",
    "Spans stay inside their chunk even when the pause between chunks is short.",
    runs([(14.0, 0.2), (14.0, 0.2), (14.0, 0.0)]),
    [
        seg("První blok.", [("První", 1.0, 2.0), ("blok.", 20.0, 21.0)]),
        seg("Druhý blok.", [("Druhý", 29.0, 30.0), ("blok.", 38.0, 39.0)]),
    ],
)

case(
    "split_long_run_no_cut_fits_falls_back_to_widest_gap",
    "When no single cut leaves both parts within 30 s, the run is cut at its widest pause anyway, and the long part is cut again.",
    runs([(0.75, 0.95)] * 9 + [(0.75, 0.99)] + [(0.75, 0.95)] * 29 + [(0.75, 0.0)]),
    [seg("Slovo.", [("Slovo.", 0.2, 0.7)])],
)

case(
    "merge_short_refused_on_both_sides",
    "A short span stays alone when joining either neighbour would pass 30 s, even though both are in its chunk.",
    runs([(14.0, 15.5), (0.9, 15.5), (14.0, 0.0)]),
    [
        seg(
            "Dlouhá řeč. Ano. Další řeč.",
            [
                ("Dlouhá", 1.0, 1.5),
                ("řeč.", 12.0, 13.0),
                ("Ano.", 29.6, 30.3),
                ("Další", 46.0, 46.5),
                ("řeč.", 47.0, 48.0),
            ],
        )
    ],
)

case(
    "words_outside_all_regions_go_to_nearest_span",
    "A word timed before the first region or after the last one belongs to the nearest region's span.",
    [(5.0, 10.0), (12.0, 15.0)],
    [
        seg(
            "Před začátkem. Po konci.",
            [("Před", 1.0, 2.0), ("začátkem.", 6.0, 7.0), ("Po", 13.0, 13.5), ("konci.", 20.0, 21.0)],
        )
    ],
)

cases.append(
    {
        "name": "words_with_missing_or_non_numeric_times",
        "why": "A word without usable times counts as spoken at 0 s (or at its start when only the end is missing), so it goes to the nearest region's span; its text is still cut from the segment text in order.",
        "transcript": transcript(
            runs([(4.0, 2.0), (4.0, 0.0)]),
            [
                {
                    "text": "Jedna dva tři čtyři pět.",
                    "words": [
                        {"word": "Jedna"},
                        {"word": "dva", "start": "1.5", "end": None},
                        {"word": "tři", "start": True, "end": 7.5},
                        {"word": "čtyři", "start": 7.0},
                        {"word": "pět.", "start": 8.0, "end": {"seconds": 8.5}},
                    ],
                }
            ],
        ),
    }
)

case(
    "word_order_regresses_across_spans",
    "When a later word is timed in an earlier span, the segment text cannot be cut in order and each span gets its words joined by spaces.",
    runs([(4.0, 2.0), (4.0, 0.0)]),
    [
        seg(
            "Jedna dva tři.",
            [("Jedna", 0.5, 1.0), ("dva", 6.5, 7.0), ("tři.", 1.5, 2.0)],
        )
    ],
)

cases.append(
    {
        "name": "refuse_without_regions",
        "why": "A source without clip_timestamps cannot be segmented, so correction must not start from it.",
        "transcript": {
            "meta": {"generation_params": {"transcription_options": {}}},
            "segments": [seg("Text.", [])],
        },
    }
)
cases.append(
    {
        "name": "refuse_chunk_mismatch",
        "why": "A source whose regions rebuild into a different number of chunks than it has segments is refused.",
        "transcript": transcript(runs([(10.0, 0.0)] * 4), [seg("Jen jeden segment.", [])]),
    }
)
cases.append(
    {
        "name": "refuse_region_over_30s",
        "why": "A single region longer than 30 s rebuilds into an empty chunk before it, which no segment can be decoded from, so the source is refused even when the segment count matches.",
        "transcript": transcript([(0.0, 31.0)], [seg("", []), seg("Dlouhá řeč.", [])]),
    }
)
cases.append(
    {
        "name": "refuse_unsorted_regions",
        "why": "Regions out of audio order are not VAD output and are refused.",
        "transcript": transcript([(10.0, 15.0), (0.0, 5.0)], [seg("Text.", [])]),
    }
)
cases.append(
    {
        "name": "refuse_overlapping_regions",
        "why": "Regions that overlap are not VAD output and are refused; touching regions are fine (see chunk_packing).",
        "transcript": transcript([(0.0, 10.0), (5.0, 15.0)], [seg("Text.", [])]),
    }
)
cases.append(
    {
        "name": "refuse_empty_region",
        "why": "A region that ends where it starts holds no speech and is refused.",
        "transcript": transcript([(0.0, 5.0), (5.0, 5.0)], [seg("Text.", [])]),
    }
)
cases.append(
    {
        "name": "refuse_non_list_segments",
        "why": "A source whose segments are not a list has no segments to match its chunks and is refused.",
        "transcript": {
            **transcript([(0.0, 5.0)], []),
            "segments": {"0": seg("Text.", [])},
        },
    }
)
cases.append(
    {
        "name": "refuse_non_object_meta",
        "why": "A source whose meta is not an object records no VAD regions and is refused.",
        "transcript": {"meta": "none", "segments": [seg("Text.", [])]},
    }
)

# A source without decoded chunks: the same VAD's regions as top-level
# `vad_segments` in seconds, and segments that are sentences, not chunks.
VAD_REGIONS = [(1, 6), (6.4, 12), (14, 20), (20.3, 31), (33, 36)]


def vad_transcript(regions, sentences):
    return {
        "meta": {"generation_params": {}},
        "vad_segments": [{"start": a, "end": b} for a, b in regions],
        "segments": [seg(" ".join(w for w, _, _ in words), words) for words in sentences],
    }


def vad_case(name, why, regions, sentences):
    cases.append({"name": name, "why": why, "transcript": vad_transcript(regions, sentences)})


vad_case(
    "vad_words_placed_by_start",
    "A source without decoded chunks carries the VAD regions as vad_segments. Its audio is cut as "
    "for a decoded source; its segments are sentences, so every word goes to the region holding "
    "its start, whichever sentence it is in. The second word's end is stretched across the pause, "
    "which must not move it.",
    VAD_REGIONS,
    [
        [("One", 1.2, 2), ("two.", 2, 13.9)],
        [("Three", 14.1, 15), ("four", 15, 20.3), ("five.", 20.3, 21)],
        [("Six.", 33.5, 34)],
    ],
)
vad_case(
    "vad_word_in_pause_goes_to_nearest_region",
    "A word starting in a pause goes to the nearest region by distance, the earlier one on a tie.",
    VAD_REGIONS,
    [[("late", 12.5, 12.8), ("tie", 13, 13.2), ("early", 13.6, 14.2)]],
)
vad_case(
    "vad_span_without_words_is_empty",
    "Speech the source wrote nothing for still gets its spans, with empty text.",
    VAD_REGIONS,
    [[("only", 34, 35)]],
)
vad_case(
    "vad_word_without_time_stays_with_previous",
    "A word without a usable start stays with the word before it; before any timed word it goes "
    "to the first region.",
    VAD_REGIONS,
    [[("first", None, None), ("timed", 15, 15.5), ("untimed", "x", 16), ("last.", 34, 35)]],
)
vad_case(
    "vad_words_just_outside_all_regions",
    "Words that start up to a second before the first region or after the last one go to those "
    "regions.",
    VAD_REGIONS,
    [[("before", 0.2, 0.5), ("after", 37, 38)]],
)
vad_case(
    "vad_word_far_from_speech_goes_to_no_span",
    "A word that starts more than a second from every region was said where no speech was "
    "detected, so no span's audio holds it. It goes to no span, before the first region, in a "
    "long pause and after the last region alike; a word exactly a second away is still placed.",
    [(2, 6), (20, 26)],
    [
        [("early", 0.5, 0.8), ("One.", 2.5, 3)],
        [("edge", 7, 7.2), ("quiet", 10, 10.5), ("question?", 11, 11.4)],
        [("Two.", 21, 22), ("late", 27.5, 28)],
    ],
)
vad_case(
    "vad_untimed_word_after_left_out_word",
    "A word without a time stays with the word before it, so after a word that goes to no span "
    "it goes to none either, until the next timed word.",
    [(2, 6), (20, 26)],
    [[("One.", 2.5, 3), ("quiet", 10, 10.5), ("untimed", None, None), ("Two.", 21, 22)]],
)
vad_case(
    "vad_seconds_round_to_samples",
    "Region times are seconds and round to whole samples.",
    [(0.50003, 2.49997), (2.5, 4.00003)],
    [[("a", 1, 2), ("b", 3, 4)]],
)
cases.append(
    {
        "name": "vad_segments_ignored_for_decoded_source",
        "why": "A source that records clip_timestamps is cut from its decoded chunks even when "
        "vad_segments is present.",
        "transcript": {
            **transcript([(1.0, 6.0)], [seg("Dobrý den.", [("Dobrý", 1.1, 1.5), ("den.", 1.5, 2.0)])]),
            "vad_segments": [{"start": 10, "end": 12}],
        },
    }
)
vad_case(
    "refuse_vad_region_over_30s",
    "A region of more than 30 s of speech cannot be one model input, so the source is refused.",
    [(0, 31), (32, 33)],
    [[("a", 1, 2)]],
)
vad_case(
    "refuse_vad_negative_time",
    "A region time is a non-negative number of seconds.",
    [(-1, 2)],
    [[("a", 1, 2)]],
)
vad_case(
    "refuse_vad_empty_region",
    "A region that ends where it starts holds no speech and is refused.",
    [(5, 5)],
    [[("a", 1, 2)]],
)
vad_case(
    "refuse_vad_overlapping_regions",
    "Regions must be in audio order and must not overlap.",
    [(1, 5), (4, 8)],
    [[("a", 1, 2)]],
)
vad_case(
    "refuse_empty_vad_segments",
    "An empty vad_segments list records no regions.",
    [],
    [[("a", 1, 2)]],
)

cases.append(
    {
        "name": "refuse_vad_text_without_words",
        "why": "Only words can be placed in the regions. A segment that has text and no words "
        "would lose it, so the source is refused.",
        "transcript": {
            "meta": {"generation_params": {}},
            "vad_segments": [{"start": 1, "end": 6}],
            "segments": [seg("One.", [("One.", 1.2, 2)]), {"text": "Two.", "words": []}],
        },
    }
)

real = None
if len(sys.argv) > 1:
    real = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
elif CONTRACT_PATH.exists():
    previous = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    real = next(
        (c["transcript"] for c in previous["cases"] if c["name"] == "production_timing"), None
    )
if real is not None:
    cases.append(
        {
            "name": "production_timing",
            "why": "Region and word timing from the start of a production transcript, with placeholder words, to keep both ports exact on real floats.",
            "transcript": real,
        }
    )

for c in cases:
    try:
        result = cs.segment_transcript(c["transcript"])
        c["expected"] = {
            "chunkCount": result.chunk_count,
            "spans": [cs.span_to_contract(sp) for sp in result.spans],
        }
    except cs.SegmentationError as exc:
        c["expected"] = {"error": exc.code}

doc = {
    "description": (
        "Correction spans cut from VAD regions (ADR 0012): from the chunks a transcript was decoded in, "
        "or, for a source that only carries the regions as vad_segments, with its words placed by their "
        "start and those said more than a second from every region left out. "
        "besedy/lib/correction_segmentation.py "
        "and web/src/lib/correction/segmentation.ts must both turn every case's transcript into its "
        "expected output; tests/test_correction_segmentation.py and "
        "web/tests/unit/correction-segmentation-contract.test.ts check that. Change all three together "
        "and bump the version when the output changes."
    ),
    "version": cs.SEGMENTATION_VERSION,
    "params": {
        "sampleRate": cs.SAMPLE_RATE,
        "maxChunkSpeechSamples": cs.MAX_CHUNK_SPEECH_SAMPLES,
        "splitGapSamples": cs.SPLIT_GAP_SAMPLES,
        "maxSpanSamples": cs.MAX_SPAN_SAMPLES,
        "mergeBelowSamples": cs.MERGE_BELOW_SAMPLES,
    },
    "normalization": [
        {"input": raw, "expected": cs.normalize_span_text(raw), "why": why}
        for raw, why in [
            ("  Dobrý   den.  ", "Leading, trailing and repeated spaces collapse."),
            ("a\r\nb\rc\nd", "Line breaks of every kind become one space."),
            (
                "a" + chr(0xA0) + chr(0x200B) + " b",
                "No-break and zero-width spaces count as whitespace.",
            ),
            (
                "a" + chr(0xFEFF) + "b" + chr(0x180E) + "c",
                "BOM and Mongolian vowel separator count as whitespace.",
            ),
            (
                "a" + chr(0x3000) + "b" + chr(0x2028) + "c",
                "Ideographic space and line separator count as whitespace.",
            ),
            (
                "a" + chr(0x85) + "b" + chr(0x1C) + "c",
                "NEL and information separators stay: JavaScript does not treat them as whitespace.",
            ),
            (
                chr(0x85) + " a " + chr(0x85),
                "NEL stays at the ends too: trimming removes only what JavaScript trims.",
            ),
            (
                "e" + chr(0x30C) + "sky",
                "Text is composed to NFC (e + combining caron becomes one letter).",
            ),
        ]
    ],
    "cases": cases,
}
text = json.dumps(doc, ensure_ascii=False, indent=2)
# Keep invisible characters visible as JSON escapes.
text = "".join(
    ch
    if ch in "\n"
    or (
        32 <= ord(ch)
        and ord(ch) not in (0x85, 0xA0, 0x180E, 0x2028, 0x2029, 0x3000, 0xFEFF)
        and not 0x2000 <= ord(ch) <= 0x200B
    )
    else "\\u%04x" % ord(ch)
    for ch in text
)
with open(CONTRACT_PATH, "w", encoding="utf-8") as f:
    f.write(text + "\n")
print(len(cases), "cases")
for c in cases:
    e = c["expected"]
    print(
        f"{c['name']}: "
        + (
            e["error"]
            if "error" in e
            else f"{e['chunkCount']} chunks, "
            + " | ".join(
                f"c{sp['chunk']} r{sp['firstRegion']}-{sp['lastRegion']} {(sp['endSample'] - sp['startSample']) / SR:.2f}s w{sp['wordIndices']} {sp['text']!r}"
                for sp in e["spans"]
            )
        )
    )
