"""Builds the FFmpeg filter string from the structured settings."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from voiceclean.config import EqualizerBand, FilterSettings, LoudnormSettings


class FilterChainBuilder:
    """Turns the EQ settings into one `-af` string, in the approved order."""

    def __init__(self, filters: FilterSettings, loudnorm: LoudnormSettings) -> None:
        """Keeps the settings; the loudnorm step is appended only when it is enabled."""
        self._filters = filters
        self._loudnorm = loudnorm

    def build(self) -> str:
        """Returns the comma separated filter graph for FFmpeg."""
        steps = [
            f"highpass=f={self._num(self._filters.highpass_hz)}",
            *(self._equalizer(band) for band in self._filters.equalizers),
            self._compressor(),
            f"deesser=i={self._num(self._filters.deesser_intensity)}",
        ]
        if self._loudnorm.enabled:
            steps.append(self._loudnorm_step())
        return ",".join(steps)

    @staticmethod
    def _num(value: float) -> str:
        """Formats a number the way FFmpeg reads it: 80, not 80.0; 1.2, not 1.20."""
        return f"{value:g}"

    def _equalizer(self, band: EqualizerBand) -> str:
        """One `equalizer` band: frequency, width type, width and gain."""
        return (
            f"equalizer=f={self._num(band.frequency_hz)}"
            f":t={band.width_type}"
            f":w={self._num(band.width)}"
            f":g={self._num(band.gain_db)}"
        )

    def _compressor(self) -> str:
        """The `acompressor` step; the threshold carries its unit."""
        c = self._filters.compressor
        return (
            f"acompressor=threshold={self._num(c.threshold_db)}dB"
            f":ratio={self._num(c.ratio)}"
            f":attack={self._num(c.attack_ms)}"
            f":release={self._num(c.release_ms)}"
            f":makeup={self._num(c.makeup_db)}"
        )

    def _loudnorm_step(self) -> str:
        """The EBU R128 `loudnorm` step, one pass."""
        n = self._loudnorm
        return (
            f"loudnorm=I={self._num(n.target_lufs)}"
            f":TP={self._num(n.true_peak)}"
            f":LRA={self._num(n.lra)}"
        )
