"""Validated settings, loaded from `config/matte.yaml`.

Only the head-tracking settings migrated to Cutwright (task P2.10). The
RobustVideoMatting engine that used to live beside them is GPL-3.0 and
constitution C6 forbids depending on GPL code, so it was not copied; the
Cutwright matte engine is BiRefNet in the `mattehq` tool.
"""

from __future__ import annotations

from pathlib import Path

import yaml
from pydantic import BaseModel, ConfigDict, Field

DEFAULT_CONFIG = Path(__file__).resolve().parents[2] / "config" / "matte.yaml"


class _Strict(BaseModel):
    """Base model that rejects unknown keys, so a typo in the config fails early."""

    model_config = ConfigDict(extra="forbid", frozen=True)


class HeadSettings(_Strict):
    """How the head and shoulders are read from an alpha video."""

    alpha_threshold: float = Field(gt=0, lt=1)
    row_min_coverage: float = Field(gt=0, le=1)
    side_margin: float = Field(ge=0, lt=0.5)
    head_band_px: int = Field(gt=0)
    shoulder_offset_px: int = Field(gt=0)


class Settings(_Strict):
    """Everything `matte` reads from its config file."""

    head: HeadSettings


class SettingsLoader:
    """Reads and validates the YAML config."""

    def __init__(self, path: Path = DEFAULT_CONFIG) -> None:
        """Remembers which config file to read.

        Args:
            path: YAML file to load. Defaults to the shipped config.
        """
        self._path = path

    def load(self) -> Settings:
        """Parses and validates the file; unknown keys are an error.

        Returns:
            The validated settings.
        """
        raw = yaml.safe_load(self._path.read_text("utf-8"))
        return Settings.model_validate(raw)
