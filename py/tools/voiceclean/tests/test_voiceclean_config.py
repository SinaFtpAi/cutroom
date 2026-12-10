"""Tests for the shipped voiceclean config and its validation rules."""

from pathlib import Path

import pytest
from pydantic import ValidationError
from voiceclean.config import DEFAULT_CONFIG, SettingsLoader


def test_the_shipped_config_loads_with_the_approved_values() -> None:
    """The shipped config loads with every approved Studio value."""
    settings = SettingsLoader(DEFAULT_CONFIG).load()
    assert settings.output.sample_rate == 48_000
    assert settings.output.codec == "pcm_f32le"
    assert settings.output.channels == 1
    assert settings.deepfilter.model == "DeepFilterNet3"
    assert settings.deepfilter.attenuation_limit_db is None
    assert settings.filters.highpass_hz == 80
    assert [band.frequency_hz for band in settings.filters.equalizers] == [250, 3500, 9000]
    assert settings.filters.compressor.threshold_db == -28
    assert settings.filters.deesser_intensity == 0.3
    assert settings.loudnorm.enabled is False
    assert settings.loudnorm.target_lufs == -14


def test_unknown_keys_are_rejected(tmp_path: Path) -> None:
    """An unknown key in the config file is a validation error.

    Args:
        tmp_path: Pytest temp directory holding the bad config copy.
    """
    bad = tmp_path / "c.yaml"
    bad.write_text(DEFAULT_CONFIG.read_text("utf-8") + "\nsurprise: 1\n", "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()


def test_overlap_must_leave_room_for_two_crossfades(tmp_path: Path) -> None:
    """An overlap of half a chunk or more is a validation error.

    Args:
        tmp_path: Pytest temp directory holding the bad config copy.
    """
    bad = tmp_path / "c.yaml"
    text = DEFAULT_CONFIG.read_text("utf-8").replace("overlap_s: 1.0", "overlap_s: 30.0")
    bad.write_text(text, "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()


def test_the_output_codec_is_float_so_overs_are_not_clipped() -> None:
    """The output codec is float PCM, so peaks above 0 dBFS survive."""
    settings = SettingsLoader(DEFAULT_CONFIG).load()
    assert settings.output.codec.startswith("pcm_f")


def test_the_sample_rate_lives_under_output(tmp_path: Path) -> None:
    """A zero sample rate under output is a validation error.

    Args:
        tmp_path: Pytest temp directory holding the bad config copy.
    """
    bad = tmp_path / "c.yaml"
    text = DEFAULT_CONFIG.read_text("utf-8").replace("sample_rate: 48000", "sample_rate: 0")
    bad.write_text(text, "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()
