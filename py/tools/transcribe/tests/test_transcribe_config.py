from pathlib import Path

import pytest
from pydantic import ValidationError

from transcribe.config import DEFAULT_CONFIG, SettingsLoader


def test_the_shipped_config_loads_and_resolves_paths() -> None:
    settings = SettingsLoader(DEFAULT_CONFIG).load()
    assert settings.engine == "taraneh"
    # Demo2's locked cloud model in the workspace format documentation; changing the
    # shipped default is a decision, so the test pins it.
    assert settings.gemini.model == "google/gemini-3.8-flash"
    assert settings.glossary.is_absolute()
    assert settings.glossary.exists()
    assert "~" not in str(settings.cache_dir)
    assert settings.vad.max_segment_s <= 30


def test_unknown_keys_are_rejected(tmp_path: Path) -> None:
    bad = tmp_path / "c.yaml"
    bad.write_text(DEFAULT_CONFIG.read_text("utf-8") + "\nsurprise: 1\n", "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()
