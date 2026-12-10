"""Tests for the FFmpeg filter-chain builder and its approved chain."""

from voiceclean.config import DEFAULT_CONFIG, Settings, SettingsLoader
from voiceclean.filters import FilterChainBuilder

APPROVED_CHAIN = (
    "highpass=f=80,"
    "equalizer=f=250:t=q:w=1:g=-2,"
    "equalizer=f=3500:t=q:w=1.2:g=3,"
    "equalizer=f=9000:t=h:w=0.7:g=2,"
    "acompressor=threshold=-28dB:ratio=3:attack=8:release=120:makeup=6,"
    "deesser=i=0.3"
)


def _settings() -> Settings:
    """Load the shipped settings for the builder tests.

    Returns:
        The validated shipped config.
    """
    return SettingsLoader(DEFAULT_CONFIG).load()


def test_the_shipped_settings_build_the_approved_chain() -> None:
    """The shipped settings build exactly the approved filter string."""
    settings = _settings()
    graph = FilterChainBuilder(settings.filters, settings.loudnorm).build()
    assert graph == APPROVED_CHAIN


def test_loudnorm_is_appended_only_when_enabled() -> None:
    """Enabling loudnorm appends its step at the end of the chain."""
    settings = _settings()
    on = settings.loudnorm.model_copy(update={"enabled": True})
    graph = FilterChainBuilder(settings.filters, on).build()
    assert graph == f"{APPROVED_CHAIN},loudnorm=I=-14:TP=-1:LRA=11"
