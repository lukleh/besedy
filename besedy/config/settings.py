"""Centralized configuration for Besedy.

Usage:
    from besedy.config.settings import config

    workflows = config.transcription_workflows
    rate = config.audio.sample_rate
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field, fields
from pathlib import Path
from typing import Any, cast

from dotenv import load_dotenv

from besedy.core.paths_common import resolve_xdg_root
from besedy.lib.workflow.language import (
    DEFAULT_TRANSCRIPTION_LANGUAGE,
    normalize_config_language,
    validate_workflow_language,
)

load_dotenv()


@dataclass
class PathsConfig:
    """Output directory paths for pipeline artifacts.

    Attributes:
        audio_artifacts_dir: Base directory for normalized, archived, and joined
            audio artifacts. Required; an empty value is an error unless
            BESEDY_AUDIO_ARTIFACTS_ROOT is set.
        joined_audio_dir: Subdirectory under audio_artifacts_dir for joined
            audio files created by `catalog join`. Defaults to "joined_audio".
        original_audio_dir: Directory for backup of original source audio files
            after joining. If empty, originals are left in place. If relative,
            resolves under audio_artifacts_dir.
        text_data_dir: Base directory for text artifacts (catalog CSVs,
            transcripts and speaker clusters). Required; an
            empty value is an error unless BESEDY_TEXT_DATA_ROOT is set.
            Creates catalogs/ and transcripts/ subdirectories.
            Each transcript generation contains
            {workflow}/{output_component}/{audio_hash}/transcript.json.
        sources_dir: Directory for recording sources (URLs/files) managed by
            the web app. Defaults to text_data_dir when empty.
        uploads_dir: Directory where the web app stores admin-uploaded
            recordings and the ingest worker keeps accepted/rejected files.
            Absolute, or relative to audio_artifacts_dir. Required for the
            web ingest feature.
        corrections_dir: Directory for human transcript correction workspaces
            and their published artifacts. Absolute, or relative to
            text_data_dir. Defaults to <text_data_dir>/corrections. It is
            deliberately outside the transcripts tree, which ADR 0002 keeps
            immutable.
        transcripts_dir: Parent directory for transcript generations, relative
            to text_data_dir. Defaults to "transcripts".
        speaker_clusters_dir: Directory name for speaker clustering results from
            cross-file speaker matching.
    """

    speaker_clusters_dir: str
    transcripts_dir: str = "transcripts"
    audio_artifacts_dir: str = ""
    joined_audio_dir: str = "joined_audio"
    original_audio_dir: str = ""
    text_data_dir: str = ""
    sources_dir: str = ""
    uploads_dir: str = ""
    corrections_dir: str = ""


@dataclass
class AudioConfig:
    """Audio processing configuration.

    Attributes:
        sample_rate: Target sample rate in Hz. Must be 16000 - all workflows
            (canary-nemo, faster-whisper, whisperx) expect 16kHz mono WAV.
            Changing this requires re-staging all audio files.
    """

    sample_rate: int


@dataclass
class TranscriptionWorkflowConfig:
    """Configured transcription workflow variants.

    Each entry describes a concrete backend/model/strategy combination.
    """

    workflow_id: str
    workflow_label: str
    model: str
    language: str
    vad_model: str | None = None
    align_model: str | None = None
    strategy: str | None = None
    # gemini-transcribe only: absolute path of the custom vocabulary file.
    vocabulary_file: str | None = None
    pipeline_default: bool = True
    expected_default: bool = True


@dataclass
class VadConfig:
    """Voice Activity Detection configuration.

    Attributes:
        min_silence_ms: Minimum silence duration (ms) between speech segments.
            Lower values create more segments; higher values merge adjacent speech.
            Typical range: 100-2000ms. Optional: omit to use backend defaults.
        filter_enabled: Whether to filter non-speech segments using VAD.
        word_timestamps: Request word-level timestamps from ASR models.
            Required for merge pipeline alignment.
    """

    filter_enabled: bool
    word_timestamps: bool
    min_silence_ms: int | None = None


@dataclass
class NemoConfig:
    """NeMo-specific configuration.

    Attributes:
        min_silence_duration: Minimum silence duration (seconds) for NeMo's
            internal VAD. Affects segment boundary detection. Range: 0.05-0.5.
        precision: Decimal precision for timestamp rounding in NeMo output.
    """

    min_silence_duration: float
    precision: int


@dataclass
class WebConfig:
    """Web application configuration."""

    superadmin_email: str | None = None


@dataclass
class RagConfig:
    """RAG model configuration.

    Attributes:
        colbert_model: Hugging Face id of the ColBERT retrieval model. Empty
            means use the built-in default (jinaai/jina-colbert-v2). Overridden
            by the RAG_COLBERT_MODEL env var and by explicit CLI/API values.
            Note the built-in default is CC-BY-NC-4.0 (non-commercial); set a
            permissively-licensed model here for commercial deployments.
    """

    colbert_model: str = ""


@dataclass
class PipelineConfig:
    """Optional steps of ``catalog run-pipeline``.

    Attributes:
        speakers: Run speaker detection (pyannote) and cross-recording speaker
            matching after transcription. Off unless set to ``true``.
    """

    speakers: bool = False

    def __post_init__(self) -> None:
        if not isinstance(self.speakers, bool):
            raise ValueError("[pipeline] speakers must be true or false.")


def _load_transcription_workflows(
    data: dict[str, Any],
    config_dir: Path = Path(),
) -> list[TranscriptionWorkflowConfig]:
    raw = data.get("transcription_workflows")
    if not raw:
        raise KeyError(
            "Missing 'transcription_workflows' in config. "
            "Define at least one [[transcription_workflows]] entry."
        )
    if not isinstance(raw, list):
        raise TypeError("'transcription_workflows' must be an array of tables")

    from besedy.lib.backend_ids import TRANSCRIPTION_WORKFLOW_IDS

    configs: list[TranscriptionWorkflowConfig] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            raise TypeError(f"transcription_workflows[{idx}] must be a table")
        item = cast(dict[str, Any], item)

        workflow_id = (item.get("workflow_id") or "").strip()
        if not workflow_id:
            raise ValueError(f"transcription_workflows[{idx}] missing workflow_id")
        if workflow_id not in TRANSCRIPTION_WORKFLOW_IDS:
            raise ValueError(
                f"transcription_workflows[{idx}] workflow_id {workflow_id!r} is not supported"
            )

        workflow_label = (item.get("workflow_label") or "").strip()
        if not workflow_label:
            raise ValueError(f"transcription_workflows[{idx}] missing workflow_label")

        model = (item.get("model") or "").strip()
        if not model:
            raise ValueError(f"transcription_workflows[{idx}] missing model")

        vad_model = item.get("vad_model")
        align_model = item.get("align_model")
        strategy = item.get("strategy")
        vocabulary_file = item.get("vocabulary_file")

        if vocabulary_file is not None:
            if workflow_id != "gemini-transcribe":
                raise ValueError(
                    f"transcription_workflows[{idx}] vocabulary_file is only valid for gemini-transcribe"
                )
            if not isinstance(vocabulary_file, str) or not vocabulary_file.strip():
                raise ValueError(
                    f"transcription_workflows[{idx}] vocabulary_file must be a file path"
                )
            # A relative path is relative to the config file, not the working directory.
            vocabulary_file = str(config_dir / Path(vocabulary_file.strip()).expanduser())

        is_nemo = workflow_id in {"canary-nemo", "canary-nemo-beam"}
        context = f"transcription_workflows[{idx}]"
        language = normalize_config_language(
            item.get("language", DEFAULT_TRANSCRIPTION_LANGUAGE), context=context
        )
        validate_workflow_language(workflow_id, language, align_model, context=context)

        pipeline_default = bool(item.get("pipeline_default", True))
        expected_default = bool(item.get("expected_default", pipeline_default))

        if is_nemo:
            if not strategy:
                raise ValueError(
                    f"transcription_workflows[{idx}] missing strategy for {workflow_id}"
                )
            if strategy not in {"greedy", "beam"}:
                raise ValueError(
                    f"transcription_workflows[{idx}] invalid strategy {strategy!r} for {workflow_id}"
                )
            if workflow_id == "canary-nemo" and strategy != "greedy":
                raise ValueError(
                    f'transcription_workflows[{idx}] canary-nemo must use strategy = "greedy"'
                )
            if workflow_id == "canary-nemo-beam" and strategy != "beam":
                raise ValueError(
                    f'transcription_workflows[{idx}] canary-nemo-beam must use strategy = "beam"'
                )
            if not vad_model:
                raise ValueError(f"transcription_workflows[{idx}] missing vad_model")
            if workflow_id == "canary-nemo-beam" and not align_model:
                raise ValueError(
                    f"transcription_workflows[{idx}] missing align_model for {workflow_id}"
                )
        elif workflow_id == "gemini-transcribe":
            # The remote service segments and aligns by itself, so neither
            # model is part of this workflow's identity.
            if strategy or vad_model or align_model:
                raise ValueError(
                    f"transcription_workflows[{idx}] {workflow_id} takes only model, language and vocabulary_file; "
                    "remove strategy, vad_model and align_model"
                )
        else:
            if strategy:
                raise ValueError(
                    f"transcription_workflows[{idx}] strategy is only valid for canary-nemo"
                )
            if not vad_model:
                raise ValueError(f"transcription_workflows[{idx}] missing vad_model")
        configs.append(
            TranscriptionWorkflowConfig(
                workflow_id=workflow_id,
                workflow_label=workflow_label,
                model=model,
                language=language,
                vad_model=vad_model,
                align_model=align_model,
                strategy=strategy,
                vocabulary_file=vocabulary_file,
                pipeline_default=pipeline_default,
                expected_default=expected_default,
            )
        )

    return configs


@dataclass
class Config:
    """Root configuration container.

    Attributes:
        paths: Output directory paths.
        audio: Audio processing settings.
        transcription_workflows: Configured transcription workflow variants.
        vad: Voice Activity Detection settings.
        nemo: NeMo-specific settings.
        web: Web application settings.
        rag: RAG model settings (optional).
        pipeline: Optional run-pipeline steps (optional).
    """

    paths: PathsConfig
    audio: AudioConfig
    transcription_workflows: list[TranscriptionWorkflowConfig]
    vad: VadConfig
    nemo: NemoConfig
    web: WebConfig
    rag: RagConfig = field(default_factory=RagConfig)
    pipeline: PipelineConfig = field(default_factory=PipelineConfig)


_CONFIG: Config | None = None


def _resolve_preferred_config_home() -> Path:
    """Resolve the canonical config home without loading user configuration."""

    return resolve_xdg_root(
        xdg_env="XDG_CONFIG_HOME",
        default_root=Path.home() / ".config",
    )


def _find_config_file() -> Path:
    """Resolve config via explicit override or the canonical home path."""
    env_path = os.getenv("BESEDY_CONFIG")
    if env_path:
        path = Path(env_path)
        if path.exists():
            return path
        raise FileNotFoundError(f"BESEDY_CONFIG points to missing file: {env_path}")

    canonical_path = _resolve_preferred_config_home() / "besedy.toml"
    if canonical_path.exists():
        return canonical_path

    raise FileNotFoundError(
        "besedy.toml not found. Set BESEDY_CONFIG or create besedy.toml in the "
        "canonical config home."
    )


def resolve_config_path() -> Path:
    """Return the active Besedy config file path.

    This is the public counterpart to the internal config discovery logic and is
    intended for subprocess/runtime adapters that need to pass the same config
    file into isolated workers or containers.
    """

    return _find_config_file()


def _load_config() -> Config:
    """Load config from TOML file. Raises if file missing or incomplete."""
    config_path = resolve_config_path()

    with open(config_path, "rb") as f:
        data = tomllib.load(f)

    unsupported_sections = sorted(data.keys() - {item.name for item in fields(Config)})
    if unsupported_sections:
        raise ValueError(
            "Unsupported configuration sections: "
            + ", ".join(f"[{name}]" for name in unsupported_sections)
            + ". Remove them from besedy.toml."
        )

    transcription_workflows = _load_transcription_workflows(data, config_path.absolute().parent)

    return Config(
        paths=PathsConfig(**data["paths"]),
        audio=AudioConfig(**data["audio"]),
        transcription_workflows=transcription_workflows,
        vad=VadConfig(**data["vad"]),
        nemo=NemoConfig(**data["nemo"]),
        web=WebConfig(**data.get("web", {})),
        rag=RagConfig(**data.get("rag", {})),
        pipeline=PipelineConfig(**data.get("pipeline", {})),
    )


def get_config() -> Config:
    """Return the loaded Besedy config (lazy-loaded on first access)."""
    global _CONFIG
    if _CONFIG is None:
        _CONFIG = _load_config()
    return _CONFIG


def set_config(config: Config) -> None:
    """Override the global config instance (useful for tests/snippets)."""
    global _CONFIG
    _CONFIG = config


def reset_config() -> None:
    """Clear the cached config so it will be reloaded on next access."""
    global _CONFIG
    _CONFIG = None


class _ConfigProxy:
    def __getattr__(self, name: str):
        return getattr(get_config(), name)

    def __repr__(self) -> str:
        if _CONFIG is None:
            return "<BesedyConfig (lazy, not loaded)>"
        return repr(_CONFIG)


config = _ConfigProxy()
