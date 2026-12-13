"""Decodes media to 16 kHz mono float32 samples with FFmpeg (called, never linked; C6)."""

from __future__ import annotations

import math
import shutil
import subprocess
from typing import TYPE_CHECKING

import numpy as np
import numpy.typing as npt

if TYPE_CHECKING:
    from pathlib import Path

SAMPLE_RATE = 16_000
"""Sample rate the alignment model and the voice envelope both read, in samples per second."""

Samples = npt.NDArray[np.float32]
"""One decoded audio buffer: mono float32 samples at [`SAMPLE_RATE`][align.audio.SAMPLE_RATE]."""


class AudioLoader:
    """Decodes a media file (wav, mp3, mp4, mov, ...) to 16 kHz mono samples through FFmpeg."""

    def __init__(self, sample_rate: int = SAMPLE_RATE) -> None:
        """Finds FFmpeg on PATH, so a missing binary fails at construction with a clear message.

        Args:
            sample_rate: Samples per second to decode to. Defaults to the model's 16 kHz.
        """
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg is None:
            msg = "FFmpeg was not found on PATH. Install it first (see README)."
            raise RuntimeError(msg)
        self._ffmpeg = ffmpeg
        # ffprobe usually ships beside ffmpeg; `duration` falls back to a
        # decode-time measurement when it is absent, so it stays optional.
        self._ffprobe = shutil.which("ffprobe")
        self.sample_rate = sample_rate

    def load(self, path: Path) -> Samples:
        """Returns the first audio stream of `path` as float32 mono samples.

        Args:
            path: Media file FFmpeg can read.

        Returns:
            The decoded samples, copied out of the pipe buffer so the caller owns them.

        Raises:
            FileNotFoundError: If `path` does not exist.
            subprocess.CalledProcessError: If FFmpeg cannot decode the file.
        """
        if not path.is_file():
            msg = f"No such file: {path}"
            raise FileNotFoundError(msg)
        command = [
            self._ffmpeg,
            "-nostdin",
            "-loglevel",
            "error",
            "-i",
            str(path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(self.sample_rate),
            "-f",
            "f32le",
            "-",
        ]
        # The command is a fixed argument list with a resolved FFmpeg path; no shell is involved.
        result = subprocess.run(command, capture_output=True, check=True)  # noqa: S603
        return np.frombuffer(result.stdout, dtype=np.float32).copy()

    def load_window(self, path: Path, start_seconds: float, end_seconds: float) -> Samples:
        """Decodes only the span `start_seconds` to `end_seconds` of `path`.

        Alignment runs one model call per transcript segment (P8.05), so
        decoding the whole take into memory first would do work for audio
        nobody aligns. `-ss` before `-i` seeks by timestamp and FFmpeg
        discards audio until the exact start, which keeps the window
        sample-aligned with a full-file decode for PCM sources.

        Args:
            path: Media file FFmpeg can read.
            start_seconds: Window start in seconds; must not be negative.
            end_seconds: Window end in seconds; must be after the start.

        Returns:
            The window's samples as float32 mono at the loader's rate.
            A window that starts past the end of the file decodes to an
            empty array.

        Raises:
            FileNotFoundError: If `path` does not exist.
            ValueError: If the span is empty, backwards or negative.
            subprocess.CalledProcessError: If FFmpeg cannot decode the file.
        """
        if not path.is_file():
            msg = f"No such file: {path}"
            raise FileNotFoundError(msg)
        if start_seconds < 0 or end_seconds <= start_seconds:
            msg = "window end must be after window start"
            raise ValueError(msg)
        command = [
            self._ffmpeg,
            "-nostdin",
            "-loglevel",
            "error",
            "-ss",
            f"{start_seconds:.6f}",
            "-i",
            str(path),
            "-t",
            f"{end_seconds - start_seconds:.6f}",
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(self.sample_rate),
            "-f",
            "f32le",
            "-",
        ]
        result = subprocess.run(command, capture_output=True, check=True)  # noqa: S603
        return np.frombuffer(result.stdout, dtype=np.float32).copy()

    def duration(self, path: Path) -> float:
        """Returns the length of `path` in seconds, probing instead of decoding it.

        The probe value is the container (format) duration. It can differ
        slightly from the decoded sample count (edit lists, codec padding),
        which only moves the aligner's clamp by that difference; windows
        that start past the decodable audio decode short or empty and are
        handled by the caller. When ffprobe reports nothing usable (an
        empty or `N/A` duration, or a negative/non-finite value) or is not
        installed, the length is measured by decoding instead, so an
        unusable probe never surfaces as a bare `ValueError`. A file
        FFmpeg cannot decode at all still fails from the probe or the
        fallback decode.

        Args:
            path: Media file FFmpeg can read.

        Returns:
            The file's duration in seconds.

        Raises:
            FileNotFoundError: If `path` does not exist.
            subprocess.CalledProcessError: If neither ffprobe nor FFmpeg
                can read the file.
        """
        if not path.is_file():
            msg = f"No such file: {path}"
            raise FileNotFoundError(msg)
        if self._ffprobe is None:
            # No probe beside FFmpeg: measuring by decoding is slower but
            # always available, and this path is only a fallback.
            return float(len(self.load(path)) / self.sample_rate)
        command = [
            self._ffprobe,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ]
        result = subprocess.run(command, capture_output=True, check=True)  # noqa: S603
        try:
            probed = float(result.stdout.decode("utf-8").strip())
        except ValueError:
            probed = math.nan
        if not math.isfinite(probed) or probed < 0:
            # Empty/`N/A`/garbage probe output: fall back to the decoded
            # length rather than leak a bare ValueError (P8.05 fix round).
            return float(len(self.load(path)) / self.sample_rate)
        return probed
