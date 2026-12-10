"""Validated settings, loaded from `config/align.yaml`."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

DEFAULT_CONFIG = Path(__file__).resolve().parents[2] / "config" / "align.yaml"

SingleCharacter = Annotated[str, StringConstraints(min_length=1, max_length=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ModelSettings(_Strict):
    """Which wav2vec2 CTC model aligns the text, and where its weights are cached."""

    name: str = Field(min_length=1)
    language: str = Field(min_length=2)
    cache_dir: Path

    @property
    def cache_path(self) -> Path:
        """The cache directory with `~` expanded."""
        return self.cache_dir.expanduser()


class RuntimeSettings(_Strict):
    """Where the alignment model runs."""

    device: Literal["cuda", "cpu"]


class AlignmentSettings(_Strict):
    """How text is cut from the audio, and what happens to characters the model cannot read."""

    window_padding_seconds: float = Field(ge=0)
    min_segment_score: float = Field(ge=0, le=1)
    vocab_fallback: bool
    ignored_characters: tuple[SingleCharacter, ...]
    strip_characters: str


class Settings(_Strict):
    """Everything `align` reads from its config file."""

    model: ModelSettings
    runtime: RuntimeSettings
    alignment: AlignmentSettings


class SettingsLoader:
    """Reads and validates the YAML config."""

    def __init__(self, path: Path = DEFAULT_CONFIG) -> None:
        """Remembers which config file to read."""
        self._path = path

    def load(self) -> Settings:
        """Parses and validates the file. Unknown keys are an error."""
        raw = yaml.safe_load(self._path.read_text("utf-8"))
        return Settings.model_validate(raw)
