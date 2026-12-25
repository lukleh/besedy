"""Tests for besedy/workflows/transcribe_nemo.py.

Tests cover:
- VAD configuration loading (pure Python)
- Audio file collection patterns
- Hidden file detection

NeMo/torch model execution is validated in the backend environment rather than
represented by placeholder tests in this extras-free unit suite.
"""

from __future__ import annotations

import argparse
import ast
import importlib.util
import sys
from pathlib import Path

import numpy as np
import pytest
import yaml


@pytest.fixture(scope="module")
def nemo_functions():
    """Load the workflow's pure helpers without importing NeMo's GPU stack."""
    path = Path(__file__).resolve().parents[1] / "besedy/workflows/transcribe_nemo.py"
    tree = ast.parse(path.read_text())
    names = {"_load_vad_config", "_is_hidden", "collect_audio_files"}
    functions: list[ast.stmt] = [
        node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names
    ]
    namespace = {"Path": Path, "argparse": argparse, "yaml": yaml}
    exec(compile(ast.Module(body=functions, type_ignores=[]), str(path), "exec"), namespace)
    return namespace


@pytest.fixture(scope="module")
def load_vad_config(nemo_functions):
    return nemo_functions["_load_vad_config"]


@pytest.fixture(scope="module")
def is_hidden(nemo_functions):
    return nemo_functions["_is_hidden"]


@pytest.fixture(scope="module")
def collect_audio_files(nemo_functions):
    def collect(audio, audio_dir):
        return nemo_functions["collect_audio_files"](
            argparse.Namespace(audio=audio, audio_dir=audio_dir)
        )

    return collect


class TestLoadVadConfig:
    def test_load_valid_yaml_config(self, tmp_path, load_vad_config):
        config_path = tmp_path / "vad_config.yaml"
        config_path.write_text("vad:\n  parameters:\n    onset: 0.5\n    offset: 0.4\n")
        assert load_vad_config(config_path)["vad"]["parameters"]["onset"] == 0.5

    def test_load_none_returns_empty_dict(self, load_vad_config):
        assert load_vad_config(None) == {}

    def test_missing_file_raises_error(self, tmp_path, load_vad_config):
        with pytest.raises(FileNotFoundError, match="VAD config file not found"):
            load_vad_config(tmp_path / "missing.yaml")

    def test_empty_yaml_returns_empty_dict(self, tmp_path, load_vad_config):
        config_path = tmp_path / "empty.yaml"
        config_path.write_text("")
        assert load_vad_config(config_path) == {}

    @pytest.mark.parametrize(
        "settings",
        [
            "vad:\n  parameters:\n    smoothing: false\n",
            "vad:\n  parameters:\n    overlap: 0.875\n",
            "smoothing_out_dir: null\n",
        ],
    )
    def test_retired_settings_are_rejected(self, tmp_path, load_vad_config, settings):
        config_path = tmp_path / "retired.yaml"
        config_path.write_text(settings)
        with pytest.raises(ValueError, match="Unsupported frame-VAD settings"):
            load_vad_config(config_path)


class TestIsHidden:
    """Tests for hidden path detection."""

    def test_hidden_file_detected(self, is_hidden):
        """Test hidden file is detected."""
        assert is_hidden(Path("/path/to/.hidden_file.wav")) is True

    def test_hidden_directory_detected(self, is_hidden):
        """Test hidden directory in path is detected."""
        assert is_hidden(Path("/path/.hidden_dir/file.wav")) is True

    def test_normal_path_not_hidden(self, is_hidden):
        """Test normal path is not detected as hidden."""
        assert is_hidden(Path("/path/to/normal_file.wav")) is False

    def test_root_path_not_hidden(self, is_hidden):
        """Test root path is not detected as hidden."""
        assert is_hidden(Path("/file.wav")) is False

    def test_relative_hidden_path(self, is_hidden):
        """Test relative hidden path."""
        assert is_hidden(Path(".hidden/file.wav")) is True

    def test_dot_in_filename_not_hidden(self, is_hidden):
        """Test that dots in filenames (not at start) aren't hidden."""
        assert is_hidden(Path("/path/to/file.name.wav")) is False


class TestCollectAudioFiles:
    """Tests for audio file collection."""

    def test_collect_from_list(self, tmp_path, collect_audio_files):
        """Test collecting files from list."""
        audio_file = tmp_path / "test.wav"
        audio_file.touch()

        result = collect_audio_files([audio_file], None)
        assert len(result) == 1
        assert result[0] == audio_file.resolve()

    def test_collect_from_directory(self, tmp_path, collect_audio_files):
        """Test collecting files from directory."""
        (tmp_path / "audio1.wav").touch()
        (tmp_path / "audio2.wav").touch()
        (tmp_path / "subdir").mkdir()
        (tmp_path / "subdir" / "audio3.wav").touch()

        result = collect_audio_files(None, tmp_path)
        assert len(result) == 3

    def test_hidden_files_excluded(self, tmp_path, collect_audio_files):
        """Test that hidden files are excluded."""
        (tmp_path / "visible.wav").touch()
        (tmp_path / ".hidden.wav").touch()
        (tmp_path / ".hidden_dir").mkdir()
        (tmp_path / ".hidden_dir" / "audio.wav").touch()

        result = collect_audio_files(None, tmp_path)
        assert len(result) == 1
        assert result[0].name == "visible.wav"

    def test_empty_collection_raises(self, tmp_path, collect_audio_files):
        """Test that empty collection raises ValueError."""
        with pytest.raises(ValueError, match="No audio files found"):
            collect_audio_files(None, tmp_path)

    def test_nonexistent_files_filtered(self, tmp_path, collect_audio_files):
        """Test that nonexistent files are filtered out."""
        existing = tmp_path / "exists.wav"
        existing.touch()
        nonexistent = tmp_path / "missing.wav"

        result = collect_audio_files([existing, nonexistent], None)
        assert len(result) == 1

    def test_duplicates_removed(self, tmp_path, collect_audio_files):
        """Test that duplicate paths are removed."""
        audio_file = tmp_path / "test.wav"
        audio_file.touch()

        result = collect_audio_files([audio_file, audio_file, audio_file], None)
        assert len(result) == 1

    def test_results_sorted(self, tmp_path, collect_audio_files):
        """Test that results are sorted."""
        (tmp_path / "z_audio.wav").touch()
        (tmp_path / "a_audio.wav").touch()
        (tmp_path / "m_audio.wav").touch()

        result = collect_audio_files(None, tmp_path)
        names = [p.name for p in result]
        assert names == sorted(names)

    def test_non_wav_files_excluded(self, tmp_path, collect_audio_files):
        """Test that non-WAV files are excluded."""
        (tmp_path / "audio.wav").touch()
        (tmp_path / "audio.mp3").touch()
        (tmp_path / "audio.txt").touch()

        result = collect_audio_files(None, tmp_path)
        assert len(result) == 1
        assert result[0].suffix == ".wav"


class TestChunkingDefaults:
    """Tests for NeMo segment chunking defaults."""

    @staticmethod
    def _load_segments_module():
        module_path = (
            Path(__file__).resolve().parents[1] / "besedy" / "lib" / "nemo" / "segments.py"
        )
        spec = importlib.util.spec_from_file_location("test_nemo_segments_module", module_path)
        assert spec is not None
        assert spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        return module

    def test_build_chunking_params_uses_dataclass_default_max_segment_length(self):
        """Chunking can be enabled without requiring a NemoConfig max length field."""
        segments = self._load_segments_module()

        params = segments.build_chunking_params(
            chunk_length=None,
            chunk_min_silence_ms=250,
            chunk_silence_threshold=None,
            default_silence_threshold=0.42,
        )

        assert params.max_segment_length == 30.0
        assert params.min_silence_duration == 0.25
        assert params.silence_threshold == 0.42

    def test_long_speech_is_split_at_30_seconds_without_any_option(self):
        """The pipeline passes no chunk option; Canary must still get the cap."""
        segments = self._load_segments_module()

        params = segments.build_chunking_params(
            chunk_length=None,
            chunk_min_silence_ms=None,
            chunk_silence_threshold=None,
            default_silence_threshold=0.42,
        )
        pieces = segments.ensure_max_segment_length(
            [{"start": 5.0, "end": 100.0}], None, 0.02, params
        )

        assert [(piece["start"], piece["end"]) for piece in pieces] == [
            (5.0, 35.0),
            (35.0, 65.0),
            (65.0, 95.0),
            (95.0, 100.0),
        ]

    def test_a_silence_across_the_limit_does_not_stretch_a_piece_past_30_seconds(self):
        segments = self._load_segments_module()
        silence = np.zeros(4000, dtype=np.float32)

        pieces = segments.ensure_max_segment_length(
            [{"start": 0.01, "end": 60.0}], silence, 0.02, segments.ChunkingParams()
        )

        assert max(piece["end"] - piece["start"] for piece in pieces) <= 30.0 + 1e-6

    def test_a_recording_without_detected_speech_is_split_too(self):
        segments = self._load_segments_module()

        pieces = segments.split_without_speech(70.5, 30.0)

        assert [(piece["start"], piece["end"]) for piece in pieces] == [
            (0.0, 30.0),
            (30.0, 60.0),
            (60.0, 70.5),
        ]
        assert len(segments.split_without_speech(0.0, 30.0)) == 1
