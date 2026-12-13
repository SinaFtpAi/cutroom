"""Validated settings, loaded from `config/transcribe.yaml`."""

from __future__ import annotations

from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field

DEFAULT_CONFIG = Path(__file__).resolve().parents[2] / "config" / "transcribe.yaml"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class VadSettings(_Strict):
    """How speech is found and grouped into segments."""

    threshold: float = Field(gt=0, lt=1)
    min_silence_ms: int = Field(gt=0)
    speech_pad_ms: int = Field(ge=0)
    max_segment_s: float = Field(gt=0, le=30)
    merge_gap_s: float = Field(ge=0)


class TaranehSettings(_Strict):
    """The Taraneh Persian model and the pinned code that runs it."""

    repo_url: str
    commit: str
    model: str
    backend: Literal["auto", "ct2", "transformers"]
    compute_type: str
    batch_size: int = Field(gt=0)
    # OpenMP threads for the CTranslate2 CPU decoder: the node's share of
    # cores. 0 lets CTranslate2 choose its default.
    threads: int = Field(default=0, ge=0)


class WhisperSettings(_Strict):
    """The plain Whisper baseline."""

    model: str
    compute_type: str
    beam_size: int = Field(gt=0)


class GeminiSettings(_Strict):
    """The cloud engine: a Gemini model reached through OpenRouter, no GPU needed."""

    model: str
    base_url: str
    # Name of the environment variable holding the key; the value never sits in the config.
    api_key_env: str
    # Fallback .env file read when the variable is unset (the openrouter tool's .env).
    env_file: Path
    timeout_seconds: float = Field(gt=0)
    # MP3 bitrate of the uploaded mono speech; lower is cheaper to send, not to bill.
    audio_bitrate: str
    # Longest file sent in one call, in seconds; longer files must be split first.
    max_audio_s: float = Field(gt=0)
    app_url: str
    app_title: str
    # Instruction sent with the audio; {duration} is filled with the file length in seconds.
    prompt: str


class Settings(_Strict):
    """Everything `transcribe` reads from its config file."""

    engine: Literal["taraneh", "taraneh-ct2-int8", "whisper", "gemini"]
    device: str
    cache_dir: Path
    glossary: Path
    vad: VadSettings
    taraneh: TaranehSettings
    whisper: WhisperSettings
    gemini: GeminiSettings


class SettingsLoader:
    """Reads the YAML config and resolves its paths."""

    def __init__(self, path: Path = DEFAULT_CONFIG) -> None:
        """Remembers which config file to read."""
        self._path = path

    def load(self) -> Settings:
        """Parses and validates the file; relative paths resolve next to it."""
        raw = yaml.safe_load(self._path.read_text("utf-8"))
        settings = Settings.model_validate(raw)
        return settings.model_copy(
            update={
                "cache_dir": self._resolve(settings.cache_dir),
                "glossary": self._resolve(settings.glossary),
                "gemini": settings.gemini.model_copy(
                    update={"env_file": self._resolve(settings.gemini.env_file)}
                ),
            }
        )

    def _resolve(self, path: Path) -> Path:
        path = path.expanduser()
        return path if path.is_absolute() else (self._path.parent / path).resolve()
