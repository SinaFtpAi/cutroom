"""Tests for the matte head-tracking config loader."""

from pathlib import Path

import pytest
from pydantic import ValidationError

from matte.config import DEFAULT_CONFIG, SettingsLoader


def test_the_shipped_config_loads_with_the_approved_values() -> None:
    settings = SettingsLoader(DEFAULT_CONFIG).load()
    assert settings.head.alpha_threshold == 0.5
    assert settings.head.row_min_coverage == 0.03
    assert settings.head.side_margin == 0.15
    assert settings.head.head_band_px == 260
    assert settings.head.shoulder_offset_px == 600


def test_unknown_keys_are_rejected(tmp_path: Path) -> None:
    bad = tmp_path / "c.yaml"
    bad.write_text(DEFAULT_CONFIG.read_text("utf-8") + "\nsurprise: 1\n", "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()


def test_alpha_threshold_must_be_a_fraction(tmp_path: Path) -> None:
    bad = tmp_path / "c.yaml"
    text = DEFAULT_CONFIG.read_text("utf-8").replace(
        "alpha_threshold: 0.5", "alpha_threshold: 1.5"
    )
    bad.write_text(text, "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()
