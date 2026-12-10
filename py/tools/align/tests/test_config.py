from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from pydantic import ValidationError

from align.config import DEFAULT_CONFIG, SettingsLoader

if TYPE_CHECKING:
    from pathlib import Path


def test_the_shipped_config_loads_with_the_approved_values() -> None:
    settings = SettingsLoader(DEFAULT_CONFIG).load()
    assert settings.model.name == "jonatasgrosman/wav2vec2-large-xlsr-53-persian"
    assert settings.model.language == "fa"
    assert settings.model.cache_path.is_absolute()
    assert settings.runtime.device == "cuda"
    assert settings.alignment.window_padding_seconds == 0.5
    assert settings.alignment.min_segment_score == 0.3
    assert settings.alignment.vocab_fallback is True
    assert "‌" in settings.alignment.ignored_characters
    assert "؟" in settings.alignment.strip_characters


def test_unknown_keys_are_rejected(tmp_path: Path) -> None:
    bad = tmp_path / "align.yaml"
    bad.write_text(DEFAULT_CONFIG.read_text("utf-8") + "\nsurprise: 1\n", "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()


@pytest.mark.parametrize("value", ["-0.1", "1.1"])
def test_the_minimum_segment_score_must_be_between_zero_and_one(tmp_path: Path, value: str) -> None:
    bad = tmp_path / "align.yaml"
    text = DEFAULT_CONFIG.read_text("utf-8").replace(
        "min_segment_score: 0.3", f"min_segment_score: {value}", 1
    )
    bad.write_text(text, "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()


def test_an_ignored_character_must_be_exactly_one_character(tmp_path: Path) -> None:
    bad = tmp_path / "align.yaml"
    text = DEFAULT_CONFIG.read_text("utf-8").replace('- "\\u200c"', '- "\\u200c\\u200d"', 1)
    bad.write_text(text, "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()
