"""Kick and snare band strengths per beat (task P6.02).

Two FFT bandpasses over the decoded section: kicks live under 120 Hz
(the kit lesson of 2026-11-27; ``music_hits.py`` read 40-150 Hz energy
right after each beat), snares carry a body near 180 Hz plus noise well
above 1 kHz, so the 1.8-6 kHz band marks them without reading kicks.
Strength is RMS energy in the 80 ms after the beat, the same window the
kit used, left unnormalised here so callers apply their own threshold.
"""

from typing import Final

import numpy as np
from numpy.typing import NDArray

__all__ = [
    "KICK_HIGH_HZ",
    "KICK_LOW_HZ",
    "SNARE_HIGH_HZ",
    "SNARE_LOW_HZ",
    "STRENGTH_WINDOW_SECONDS",
    "bandpass",
    "beat_strengths",
    "kick_strengths",
]

KICK_LOW_HZ: Final = 20.0
"""Lowest kick band edge in Hz: below this sits rumble, not kick energy."""

KICK_HIGH_HZ: Final = 120.0
"""Highest kick band edge in Hz (playbook 2026-11-27: under 120 Hz)."""

SNARE_LOW_HZ: Final = 1800.0
"""Lowest snare band edge in Hz: the noise snap above the kick body."""

SNARE_HIGH_HZ: Final = 6000.0
"""Highest snare band edge in Hz: hats and harmonics live above this."""

STRENGTH_WINDOW_SECONDS: Final = 0.08
"""Energy window after each beat, in seconds (kit music_hits.py value)."""


def bandpass(
    samples: NDArray[np.float32], sample_rate: int, *, low_hz: float, high_hz: float
) -> NDArray[np.float64]:
    """Keep only the frequency band ``low_hz`` to ``high_hz`` of a signal.

    Args:
        samples: Mono float samples.
        sample_rate: Samples per second.
        low_hz: Lowest kept frequency in Hz (inclusive).
        high_hz: Highest kept frequency in Hz (inclusive).

    Returns:
        The band-limited signal, same length and dtype family (float64).
    """
    spectrum = np.fft.rfft(samples.astype(np.float64))
    frequencies = np.fft.rfftfreq(len(samples), 1.0 / sample_rate)
    spectrum[(frequencies < low_hz) | (frequencies > high_hz)] = 0
    return np.fft.irfft(spectrum, len(samples))


def _window_rms(signal: NDArray[np.float64], start_sample: int, window_samples: int) -> float:
    """RMS energy of one signal window, 0 when the window holds no sample.

    The window is intersected with the signal bounds before slicing: a
    fitted phase can land a beat slightly before sample 0, and slicing
    at that negative start directly would wrap to the tail samples on
    a short signal (Python negative indexing) instead of measuring the
    head. A window ending at or before sample 0 holds nothing.

    Args:
        signal: Band-limited mono signal.
        start_sample: First sample of the window; may be negative.
        window_samples: Window length in samples.

    Returns:
        Root-mean-square value of the in-signal part of the window.
    """
    if window_samples <= 0:
        return 0.0
    end_sample = start_sample + window_samples
    if end_sample <= 0 or start_sample >= len(signal):
        return 0.0
    segment = signal[max(start_sample, 0) : end_sample]
    if len(segment) == 0:
        return 0.0
    return float(np.sqrt(np.mean(segment**2)))


def _band_strengths(
    samples: NDArray[np.float32],
    sample_rate: int,
    beat_times: list[float],
    *,
    low_hz: float,
    high_hz: float,
) -> NDArray[np.float64]:
    """RMS strengths of one band in the 80 ms after each beat.

    Args:
        samples: Mono float samples of the section being measured.
        sample_rate: Samples per second.
        beat_times: Beat times in seconds on the same timeline.
        low_hz: Lowest kept frequency in Hz (inclusive).
        high_hz: Highest kept frequency in Hz (inclusive).

    Returns:
        One strength per beat time, aligned with ``beat_times``.
    """
    band = bandpass(samples, sample_rate, low_hz=low_hz, high_hz=high_hz)
    window_samples = int(STRENGTH_WINDOW_SECONDS * sample_rate)
    strengths = np.zeros(len(beat_times), dtype=np.float64)
    for index, beat_time in enumerate(beat_times):
        start_sample = round(beat_time * sample_rate)
        strengths[index] = _window_rms(band, start_sample, window_samples)
    return strengths


def kick_strengths(
    samples: NDArray[np.float32], sample_rate: int, beat_times: list[float]
) -> NDArray[np.float64]:
    """Kick (under 120 Hz) strengths measured at each beat.

    The kick-only path for callers that discard the snare array (the
    finished-bed hits measurement): each whole-section FFT bandpass
    costs a full transform of the section, so measuring kicks must
    not pay for a snare transform nobody reads.

    Args:
        samples: Mono float samples of the section being measured.
        sample_rate: Samples per second.
        beat_times: Beat times in seconds on the same timeline.

    Returns:
        Kick-band RMS in the 80 ms after each beat, aligned with
        ``beat_times`` (the first array of `beat_strengths`).
    """
    return _band_strengths(
        samples, sample_rate, beat_times, low_hz=KICK_LOW_HZ, high_hz=KICK_HIGH_HZ
    )


def beat_strengths(
    samples: NDArray[np.float32], sample_rate: int, beat_times: list[float]
) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    """Kick (under 120 Hz) and snare strengths measured at each beat.

    Args:
        samples: Mono float samples of the section being measured.
        sample_rate: Samples per second.
        beat_times: Beat times in seconds on the same timeline.

    Returns:
        Two arrays aligned with ``beat_times``: kick-band RMS and
        snare-band RMS in the 80 ms after each beat.
    """
    kick_values = _band_strengths(
        samples, sample_rate, beat_times, low_hz=KICK_LOW_HZ, high_hz=KICK_HIGH_HZ
    )
    snare_values = _band_strengths(
        samples, sample_rate, beat_times, low_hz=SNARE_LOW_HZ, high_hz=SNARE_HIGH_HZ
    )
    return kick_values, snare_values
