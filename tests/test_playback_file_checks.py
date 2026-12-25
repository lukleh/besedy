"""`catalog check` and `check-durations` on playback files that are missing or damaged."""

from __future__ import annotations

import argparse
import csv
import json
from pathlib import Path

import pytest

from besedy.commands.catalog import check_durations
from besedy.commands.catalog.check import CheckResult, _pipeline_artifact_lines
from besedy.lib.analysis.coverage import require_aac_copies, require_archived_audio

HASH_A = "a" * 64
HASH_B = "b" * 64
WEBM = b"\x1aE\xdf\xa3" + b"opus" * 8
MP4 = b"\x00\x00\x00\x10ftypM4A " + b"aac." * 8


def _archive(tmp_path: Path) -> tuple[Path, dict[str, dict[str, str]]]:
    """Two archived recordings, each with a usable Opus file and AAC copy."""
    rows = {}
    for audio_hash in (HASH_A, HASH_B):
        webm = tmp_path / f"talk_{audio_hash[:8]}.webm"
        webm.write_bytes(WEBM)
        aac = webm.with_suffix(".m4a")
        aac.write_bytes(MP4)
        rows[audio_hash] = {
            "Hash": audio_hash,
            "Format": "opus",
            "Compressed Path": str(webm),
            "Compressed Size (bytes)": str(len(WEBM)),
            "Compressed AAC Path": str(aac),
            "Compressed AAC Size (bytes)": str(len(MP4)),
        }
    return tmp_path / "audio_catalog_20260101_120000_loudness_archived.csv", rows


def _write(path: Path, rows: dict[str, dict[str, str]]) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(next(iter(rows.values()))))
        writer.writeheader()
        writer.writerows(rows.values())


def _damage(path: Path, how: str) -> None:
    content = path.read_bytes()
    if how == "file missing":
        path.unlink()
    elif how == "holds no audio":
        path.write_bytes(b"")
    elif how == "recorded as":
        path.write_bytes(content[:-4])
    else:
        path.write_bytes(b"\x00" * len(content))


def test_complete_playback_files_pass(tmp_path: Path) -> None:
    manifest, rows = _archive(tmp_path)
    _write(manifest, rows)

    ok, message, stats = require_archived_audio(manifest, {HASH_A, HASH_B})
    assert (ok, message) == (True, None)
    assert stats and stats["problems"] == []
    ok, message, stats = require_aac_copies(manifest)
    assert (ok, message) == (True, None)
    assert stats == {"total": 2, "expected": 2, "problems": []}


@pytest.mark.parametrize("how", ["file missing", "holds no audio", "recorded as", "not a WebM file"])
def test_an_unusable_opus_file_is_named_and_left_to_archive(tmp_path: Path, how: str) -> None:
    manifest, rows = _archive(tmp_path)
    _write(manifest, rows)
    webm = Path(rows[HASH_A]["Compressed Path"])
    _damage(webm, how)

    outcome = require_archived_audio(manifest, {HASH_A, HASH_B})
    ok, message, stats = outcome
    assert ok is False
    assert message == "1 playback files need to be made again"
    assert stats is not None
    (problem,) = stats["problems"]
    assert (problem["hash"], problem["path"]) == (HASH_A, str(webm))
    assert how in problem["problem"]
    report = "\n".join(_pipeline_artifact_lines(CheckResult("archived_audio", *outcome), 2))
    assert f"{HASH_A[:12]}...  {webm}: {problem['problem']}" in report

    # Making the Opus file again makes its AAC copy again too.
    assert require_aac_copies(manifest)[2] == {"total": 1, "expected": 1, "problems": []}


@pytest.mark.parametrize("how", ["file missing", "holds no audio", "recorded as", "not an MP4 file"])
def test_an_unusable_aac_copy_is_reported_on_its_own(tmp_path: Path, how: str) -> None:
    manifest, rows = _archive(tmp_path)
    _write(manifest, rows)
    copy = Path(rows[HASH_B]["Compressed AAC Path"])
    _damage(copy, how)

    assert require_archived_audio(manifest, {HASH_A, HASH_B})[0] is True
    outcome = require_aac_copies(manifest)
    ok, _, stats = outcome
    assert ok is False
    assert stats is not None
    (problem,) = stats["problems"]
    assert (problem["hash"], problem["path"]) == (HASH_B, str(copy))
    assert how in problem["problem"]
    assert "--backfill-aac" in CheckResult("aac_copies", *outcome).remedy_line


def test_a_copy_that_was_never_made_is_reported(tmp_path: Path) -> None:
    manifest, rows = _archive(tmp_path)
    rows[HASH_A] |= {"Compressed AAC Path": "", "Compressed AAC Size (bytes)": ""}
    _write(manifest, rows)

    ok, _, stats = require_aac_copies(manifest)
    assert ok is False
    assert stats and [p["problem"] for p in stats["problems"]] == ["no file recorded"]


def test_an_m4a_archive_needs_no_copy(tmp_path: Path) -> None:
    manifest, rows = _archive(tmp_path)
    del rows[HASH_B]
    rows[HASH_A] |= {
        "Format": "m4a",
        "Compressed Path": rows[HASH_A]["Compressed AAC Path"],
        "Compressed Size (bytes)": str(len(MP4)),
        "Compressed AAC Path": "",
        "Compressed AAC Size (bytes)": "",
    }
    _write(manifest, rows)

    assert require_archived_audio(manifest, {HASH_A})[0] is True
    assert require_aac_copies(manifest)[0] is None


def test_a_long_list_is_cut_in_the_text_report(tmp_path: Path) -> None:
    problems = [{"hash": HASH_A, "path": f"/{i}.webm", "problem": "file missing"} for i in range(12)]
    check = CheckResult("archived_audio", False, "x", {"problems": problems})
    lines = _pipeline_artifact_lines(check, 12)
    assert sum("file missing" in line for line in lines) == 10
    assert any("and 2 more" in line for line in lines)


@pytest.mark.parametrize("output_format", ["text", "json"])
@pytest.mark.parametrize("problem", ["file missing", "no readable audio", None])
def test_check_durations_reports_files_it_cannot_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    output_format: str,
    problem: str | None,
) -> None:
    catalog = tmp_path / "audio_catalog_20260101_120000.csv"
    source = tmp_path / "talk.wav"
    source.write_bytes(b"audio")
    archived = tmp_path / "talk_aaaaaaaa.webm"
    if problem != "file missing":
        archived.write_bytes(b"" if problem else b"audio")
    _write(catalog, {HASH_A: {"Hash": HASH_A, "Full Path": str(source), "Duration": "00:00:03"}})
    _write(
        catalog.with_name(f"{catalog.stem}_loudness_archived.csv"),
        {HASH_A: {"Hash": HASH_A, "Compressed Path": str(archived), "Duration": "00:00:03"}},
    )
    monkeypatch.setattr(
        check_durations,
        "probe_audio_duration",
        lambda path, _ffprobe: 3.0 if path.read_bytes() else None,
    )
    monkeypatch.setattr(check_durations, "check_ffprobe", lambda _ffprobe: True)
    monkeypatch.setattr(check_durations, "resolve_transcripts_parent", lambda: tmp_path)

    code = check_durations.handle_check_durations(
        argparse.Namespace(csv=catalog, format=output_format)
    )

    output = capsys.readouterr().out
    assert code == (1 if problem else 0)
    if output_format == "json":
        payload = json.loads(output)
        assert payload["status"] == ("error" if problem else "success")
        assert payload["result"]["source_counts"]["Original audio"] == 1
        expected = [
            {"hash": HASH_A, "source": "Archived audio", "path": str(archived), "problem": problem}
        ]
        assert payload["result"]["unreadable"] == (expected if problem else [])
    else:
        assert ("have consistent durations" in output) is (problem is None)
        assert (f"{archived} ({problem})" in output) is (problem is not None)


def test_check_durations_does_not_blame_the_files_for_a_missing_ffprobe(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    catalog = tmp_path / "audio_catalog_20260101_120000.csv"
    _write(catalog, {HASH_A: {"Hash": HASH_A, "Full Path": str(catalog), "Duration": "00:00:03"}})

    code = check_durations.handle_check_durations(
        argparse.Namespace(csv=catalog, format="text", ffprobe_binary=str(tmp_path / "ffprobe"))
    )

    assert code == 1
    captured = capsys.readouterr()
    assert "ffprobe not found" in captured.err
    assert "could not be checked" not in captured.out
