"""Audio decoding and onset-peak detection for the beat fit (P6.02).

ffmpeg decodes the picked section to mono float samples (the tool never
links a codec library, and mp3/wav inputs share one path). Onsets are a
spectral-flux envelope over a 1024-sample STFT at hop 256: at the 22050 Hz
analysis rate one frame is about 11.6 ms, and parabolic interpolation
between flux frames recovers each peak time well enough that the robust
line fit slope lands within the 1 ms beat-period tolerance over a
multi-bar section.
"""

import subprocess
from pathlib import Path
from typing import Final

import numpy as np
from numpy.typing import NDArray

__all__ = [
    "ANALYSIS_SAMPLE_RATE",
    "decode_mono",
    "onset_peak_times",
    "probe_duration_seconds",
]

ANALYSIS_SAMPLE_RATE: Final = 22050
"""Analysis rate in Hz: beats need timing, not full-band fidelity."""

_STFT_WINDOW: Final = 1024
"""STFT window in samples at the analysis rate (about 46 ms)."""

_STFT_HOP: Final = 256
"""STFT hop in samples at the analysis rate (about 11.6 ms)."""

_STFT_BLOCK_FRAMES: Final = 2048
"""STFT frames transformed per block.

Chunking the transform bounds its transient copies (windowed frames,
magnitudes and their log) to one block of a few tens of megabytes
however long the section is, instead of growing linearly with it.
The flux envelope itself stays one float per hop (well under a
kilobyte per second of section), and the block-boundary frame diffs
against the previous block's last frame, so the envelope is identical
to the whole-section computation.
"""

_MIN_PEAK_DISTANCE_SECONDS: Final = 0.1
"""Closest two onset peaks may sit: beats never run faster than 600/min."""


def decode_mono(
    source: Path,
    *,
    section_start: float,
    section_end: float | None,
    sample_rate: int = ANALYSIS_SAMPLE_RATE,
) -> NDArray[np.float32]:
    """Decode one section of an audio file to mono float32 samples.

    Args:
        source: Source music file (any ffmpeg-readable audio).
        section_start: Section start in source seconds.
        section_end: Section end in source seconds, or None to the end
            of the file.
        sample_rate: Output samples per second.

    Returns:
        Mono float32 samples covering the section, in section order.

    Raises:
        RuntimeError: When ffmpeg cannot decode the file; the message
            carries the tail of its stderr.
    """
    trim = f"atrim={section_start:.5f}"
    if section_end is not None:
        trim += f":{section_end:.5f}"
    audio_filter = f"{trim},asetpts=PTS-STARTPTS,aresample={sample_rate}"
    command = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        str(source),
        "-vn",
        "-af",
        audio_filter,
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-f",
        "f32le",
        "-",
    ]
    result = subprocess.run(command, capture_output=True, check=False)
    if result.returncode != 0:
        tail = result.stderr.decode("utf-8", errors="replace").splitlines()[-5:]
        msg = f"ffmpeg could not decode the music section: {' '.join(tail)}"
        raise RuntimeError(msg)
    return np.frombuffer(result.stdout, dtype=np.float32).copy()


def probe_duration_seconds(source: Path) -> float:
    """Read the container duration of a media file in seconds via ffprobe.

    Loop planning needs the true file end, which a section decode cannot
    report when the picked section ends mid-file: the seam tail past the
    snapped section is only really there when the file continues that
    far. ffprobe reads the container header, so the answer is cheap
    however long the tail of the file after the section is.

    Args:
        source: Source media file (any ffprobe-readable audio).

    Returns:
        The container duration in seconds.

    Raises:
        RuntimeError: When ffprobe is not installed, fails, or reports
            no duration for the file.
    """
    command = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        str(source),
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, check=False)
    except FileNotFoundError:
        msg = "ffprobe could not read the music file: ffprobe is not installed"
        raise RuntimeError(msg) from None
    if result.returncode != 0:
        tail = "\n".join(result.stderr.splitlines()[-5:])
        msg = f"ffprobe could not read the music file: {tail}"
        raise RuntimeError(msg)
    try:
        return float(result.stdout.strip())
    except ValueError:
        msg = f"ffprobe printed no duration for {source}"
        raise RuntimeError(msg) from None


def _spectral_flux(samples: NDArray[np.float32]) -> NDArray[np.float64]:
    """Positive spectral flux per STFT frame (the onset envelope).

    Args:
        samples: Mono float samples at the analysis rate.

    Returns:
        One flux value per STFT frame, first frame included as 0.
    """
    if len(samples) < _STFT_WINDOW:
        return np.zeros(0, dtype=np.float64)
    # The sliding-window view costs nothing; only the block being
    # transformed is materialised (see _STFT_BLOCK_FRAMES).
    frames = np.lib.stride_tricks.sliding_window_view(samples, _STFT_WINDOW)[::_STFT_HOP]
    window = np.hanning(_STFT_WINDOW)
    flux = np.zeros(len(frames), dtype=np.float64)
    previous_log_magnitudes: NDArray[np.float64] | None = None
    for block_start in range(0, len(frames), _STFT_BLOCK_FRAMES):
        block_end = min(block_start + _STFT_BLOCK_FRAMES, len(frames))
        windowed = frames[block_start:block_end] * window
        log_magnitudes = np.log1p(np.abs(np.fft.rfft(windowed, axis=1)))
        if previous_log_magnitudes is not None:
            boundary = np.maximum(log_magnitudes[0] - previous_log_magnitudes, 0.0)
            flux[block_start] = float(np.sum(boundary))
        if len(log_magnitudes) > 1:
            differences = np.diff(log_magnitudes, axis=0)
            flux[block_start + 1 : block_end] = np.sum(
                np.maximum(differences, 0.0), axis=1
            )
        previous_log_magnitudes = log_magnitudes[-1]
    return flux


def _parabolic_offset(left: float, centre: float, right: float) -> float:
    """Sub-frame peak offset from three neighbouring flux values.

    Args:
        left: Flux one frame before the peak.
        centre: Flux at the peak frame.
        right: Flux one frame after the peak.

    Returns:
        Offset in frames, clamped to half a frame either way.
    """
    denominator = left - 2.0 * centre + right
    if denominator == 0:
        return 0.0
    offset = 0.5 * (left - right) / denominator
    return float(np.clip(offset, -0.5, 0.5))


def onset_peak_times(samples: NDArray[np.float32], sample_rate: int) -> list[float]:
    """Pick onset peak times (seconds) from the spectral-flux envelope.

    Peaks must be local maxima over a five-frame neighbourhood and clear
    an adaptive threshold between the median flux and its 95th
    percentile, so quiet sections still yield their beats while silence
    yields none. Peaks closer than 100 ms keep only the stronger one.

    Args:
        samples: Mono float samples at the analysis rate.
        sample_rate: Samples per second.

    Returns:
        Peak times in seconds, ascending; empty for silence.
    """
    flux = _spectral_flux(samples)
    if len(flux) < 3 or float(np.max(flux)) <= 0:
        return []
    median_flux = float(np.median(flux))
    high_flux = float(np.percentile(flux, 95))
    threshold = median_flux + 0.5 * (high_flux - median_flux)
    hop_seconds = _STFT_HOP / sample_rate
    min_distance_frames = max(1, round(_MIN_PEAK_DISTANCE_SECONDS / hop_seconds))
    candidates: list[tuple[int, float]] = []
    for frame in range(1, len(flux) - 1):
        if flux[frame] < threshold:
            continue
        neighbourhood = flux[max(0, frame - 2) : frame + 3]
        if flux[frame] < float(np.max(neighbourhood)):
            continue
        candidates.append((frame, float(flux[frame])))
    peaks: list[tuple[int, float]] = []
    for frame, value in candidates:
        if peaks and frame - peaks[-1][0] < min_distance_frames:
            if value > peaks[-1][1]:
                peaks[-1] = (frame, value)
            continue
        peaks.append((frame, value))
    times: list[float] = []
    for frame, _value in peaks:
        offset = _parabolic_offset(
            float(flux[frame - 1]), float(flux[frame]), float(flux[frame + 1])
        )
        times.append((frame + offset) * hop_seconds + 0.5 * _STFT_WINDOW / sample_rate)
    return times
