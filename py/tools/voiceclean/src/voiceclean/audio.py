"""Reads any media file as float32 mono samples, and writes the cleaned wav, through FFmpeg."""

from __future__ import annotations

import shutil
import subprocess
from typing import TYPE_CHECKING

import numpy as np
import numpy.typing as npt

if TYPE_CHECKING:
    from pathlib import Path

    from voiceclean.config import OutputSettings

Samples = npt.NDArray[np.float32]

# Raw samples travel as little endian 32 bit floats between FFmpeg and Python.
RAW_FORMAT = "f32le"


class FfmpegAudio:
    """Decodes sources and encodes the result with FFmpeg; no shell is involved."""

    def __init__(self) -> None:
        """Finds FFmpeg on PATH."""
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg is None:
            msg = "FFmpeg was not found on PATH. Install it first (see README)."
            raise RuntimeError(msg)
        self._ffmpeg = ffmpeg

    def read(self, path: Path, sample_rate: int) -> Samples:
        """Returns the first audio stream of `path` as mono samples at `sample_rate`."""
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
            str(sample_rate),
            "-f",
            RAW_FORMAT,
            "-",
        ]
        result = subprocess.run(command, capture_output=True, check=False)
        if result.returncode != 0:
            msg = f"FFmpeg could not read {path}: {result.stderr.decode(errors='replace')}"
            raise RuntimeError(msg)
        return np.frombuffer(result.stdout, dtype=np.float32).copy()

    def write(
        self,
        samples: Samples,
        path: Path,
        filter_graph: str,
        output: OutputSettings,
    ) -> None:
        """Runs `samples` through `filter_graph` and encodes them to `path`."""
        sample_rate = str(output.sample_rate)
        command = [
            self._ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            RAW_FORMAT,
            "-ar",
            sample_rate,
            "-ac",
            "1",
            "-i",
            "pipe:0",
            "-af",
            filter_graph,
            "-c:a",
            output.codec,
            "-ar",
            sample_rate,
            "-ac",
            str(output.channels),
            str(path),
        ]
        payload = np.ascontiguousarray(samples, dtype="<f4").tobytes()
        result = subprocess.run(
            command, input=payload, capture_output=True, check=False
        )
        if result.returncode != 0:
            msg = f"FFmpeg could not write {path}: {result.stderr.decode(errors='replace')}"
            raise RuntimeError(msg)
