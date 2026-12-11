"""Tests for kick/snare band strengths under 120 Hz (task P6.02)."""

import numpy as np
from music.kicks import bandpass, beat_strengths


def _synthetic_track(sample_rate: int = 22050) -> tuple[np.ndarray, list[float]]:
    """Build a 12-beat track: low kicks on downbeats, noise snare on 1 and 3.

    Args:
        sample_rate: Samples per second of the synthetic track.

    Returns:
        Mono samples and the kick beat times in seconds.
    """
    period = 0.48004
    phase = 0.37
    duration = phase + 12 * period + 0.3
    samples = np.zeros(int(duration * sample_rate), dtype=np.float64)
    times = np.arange(len(samples)) / sample_rate
    rng = np.random.default_rng(20261211)
    kick_times: list[float] = []
    for beat in range(12):
        at = phase + beat * period
        start = int(at * sample_rate)
        window = int(0.08 * sample_rate)
        envelope = np.exp(-np.arange(window) / (0.02 * sample_rate))
        if beat % 4 == 0:
            burst = np.sin(2 * np.pi * 55 * np.arange(window) / sample_rate) * envelope
            kick_times.append(at)
        elif beat % 2 == 0:
            burst = np.sin(2 * np.pi * 55 * np.arange(window) / sample_rate) * envelope * 0.2
        else:
            burst = rng.normal(0.0, 0.5, window) * np.exp(
                -np.arange(window) / (0.03 * sample_rate)
            )
        samples[start : start + window] += burst
    # A quiet high tone must never read as a kick: its band is far above 120 Hz.
    samples += 0.05 * np.sin(2 * np.pi * 3000 * times)
    return samples.astype(np.float32), kick_times


def test_lowband_keeps_a_55_hz_kick_and_drops_a_3_khz_tone() -> None:
    """The under-120 Hz band passes kicks and rejects high-frequency energy."""
    sample_rate = 22050
    samples, _kick_times = _synthetic_track(sample_rate)
    low = bandpass(samples, sample_rate, low_hz=20.0, high_hz=120.0)

    kick_start = int(0.37 * sample_rate)
    kick_window = low[kick_start : kick_start + int(0.08 * sample_rate)]
    quiet_start = int(0.10 * sample_rate)
    quiet_window = low[quiet_start : quiet_start + int(0.08 * sample_rate)]

    assert float(np.sqrt(np.mean(kick_window**2))) > 5 * float(
        np.sqrt(np.mean(quiet_window**2))
    )


def test_beat_strengths_mark_downbeat_kicks_and_backbeat_snares() -> None:
    """Kick strength peaks on bar ones; snare strength peaks on beats 1 and 3."""
    sample_rate = 22050
    period = 0.48004
    phase = 0.37
    samples, kick_times = _synthetic_track(sample_rate)
    beat_times = [phase + beat * period for beat in range(12)]

    kick_strengths, snare_strengths = beat_strengths(samples, sample_rate, beat_times)

    top_kick = float(np.max(kick_strengths))
    for downbeat in (0, 4, 8):
        assert kick_strengths[downbeat] >= top_kick * 0.8
    expected_kick_count = len(kick_times)
    assert expected_kick_count == 3
    for backbeat in (1, 3, 5, 7, 9, 11):
        assert snare_strengths[backbeat] > snare_strengths[backbeat - 1]
