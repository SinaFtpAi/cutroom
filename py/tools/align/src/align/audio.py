"""Decodes media to 16 kHz mono float32 samples with FFmpeg (called, never linked; C6)."""

from __future__ import annotations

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
