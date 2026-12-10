"""Validated settings, loaded from `config/voiceclean.yaml`."""

from __future__ import annotations

from pathlib import Path
from typing import Literal, Self

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

DEFAULT_CONFIG = Path(__file__).resolve().parents[2] / "config" / "voiceclean.yaml"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class OutputSettings(_Strict):
    """The format of the chain and of the cleaned file."""

    sample_rate: int = Field(gt=0)
    codec: str
    channels: Literal[1]


class DeepFilterSettings(_Strict):
    """How DeepFilterNet runs over a take."""

    model: str
    chunk_s: float = Field(gt=0)
    overlap_s: float = Field(gt=0)
    attenuation_limit_db: float | None = Field(default=None, ge=0)
    log_level: str

    @model_validator(mode="after")
    def check_overlap_fits_twice(self) -> Self:
        """Requires both crossfades to fit inside one chunk, so they never meet."""
        if 2 * self.overlap_s >= self.chunk_s:
            msg = "overlap_s must be less than half of chunk_s"
            raise ValueError(msg)
        return self


class EqualizerBand(_Strict):
    """One peaking or shelving band of the FFmpeg `equalizer` filter."""

    frequency_hz: float = Field(gt=0)
    width_type: Literal["h", "q", "o"]
    width: float = Field(gt=0)
    gain_db: float


class CompressorSettings(_Strict):
    """The FFmpeg `acompressor` filter."""

    threshold_db: float
    ratio: float = Field(ge=1)
    attack_ms: float = Field(gt=0)
    release_ms: float = Field(gt=0)
    makeup_db: float = Field(ge=0)


class FilterSettings(_Strict):
    """The voice EQ chain that runs after DeepFilterNet."""

    highpass_hz: float = Field(gt=0)
    equalizers: tuple[EqualizerBand, ...]
    compressor: CompressorSettings
    deesser_intensity: float = Field(ge=0, le=1)


class LoudnormSettings(_Strict):
    """EBU R128 loudness normalization. Belongs to the final mix, so it is off by default."""

    enabled: bool
    target_lufs: float = Field(lt=0)
    true_peak: float = Field(le=0)
    lra: float = Field(gt=0)


class Settings(_Strict):
    """Everything `voiceclean` reads from its config file."""

    output: OutputSettings
    deepfilter: DeepFilterSettings
    filters: FilterSettings
    loudnorm: LoudnormSettings


class SettingsLoader:
    """Reads and validates the YAML config."""

    def __init__(self, path: Path = DEFAULT_CONFIG) -> None:
        """Remembers which config file to read."""
        self._path = path

    def load(self) -> Settings:
        """Parses and validates the file; unknown keys are an error."""
        raw = yaml.safe_load(self._path.read_text("utf-8"))
        return Settings.model_validate(raw)
