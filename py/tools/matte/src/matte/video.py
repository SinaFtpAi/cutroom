"""Probes videos and pipes frames in and out through FFmpeg. No shell is involved."""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass
from fractions import Fraction
from typing import TYPE_CHECKING, Any, Self

import numpy as np

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path

    from matte.config import OutputSettings

# Rotation metadata is in degrees. A quarter or three quarter turn is an odd multiple of 90,
# which swaps width and height.
HALF_TURN_DEGREES = 180

# ffmpeg writes a frame count of "N/A" for streams that do not store one.
UNKNOWN_FRAME_COUNT = "N/A"


def _tool(name: str) -> str:
    """Returns the path of an FFmpeg tool, or fails with a hint."""
    found = shutil.which(name)
    if found is None:
        msg = f"{name} was not found on PATH. Install FFmpeg first (see README)."
        raise RuntimeError(msg)
    return found


@dataclass(frozen=True)
class VideoInfo:
    """Size, frame rate and length of the first video stream, as ffmpeg will decode it."""

    width: int
    height: int
    fps: Fraction
    frame_count: int | None


class VideoProbe:
    """Reads the first video stream of a file with ffprobe."""

    def read(self, source: Path) -> VideoInfo:
        """Returns the decoded size (rotation applied), frame rate and frame count."""
        command = [
            _tool("ffprobe"),
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_streams",
            "-of",
            "json",
            str(source),
        ]
        result = subprocess.run(command, capture_output=True, text=True, check=True)  # noqa: S603
        stream: dict[str, Any] = json.loads(result.stdout)["streams"][0]
        width, height = int(stream["width"]), int(stream["height"])
        if self._rotation(stream) % HALF_TURN_DEGREES != 0:
            width, height = height, width
        frames = stream.get("nb_frames", UNKNOWN_FRAME_COUNT)
        return VideoInfo(
            width=width,
            height=height,
            fps=Fraction(stream["r_frame_rate"]),
            frame_count=int(frames) if frames != UNKNOWN_FRAME_COUNT else None,
        )

    @staticmethod
    def _rotation(stream: dict[str, Any]) -> int:
        """Returns the display rotation in degrees, 0 when the stream has none."""
        for item in stream.get("side_data_list", []):
            if "rotation" in item:
                return int(item["rotation"])
        return 0


class FrameReader:
    """Streams decoded frames from FFmpeg, one numpy array per frame."""

    def __init__(self, source: Path, info: VideoInfo, pix_fmt: str, channels: int) -> None:
        """Remembers the file and the raw layout to decode into (`rgb24` or `gray`)."""
        self._source = source
        self._info = info
        self._pix_fmt = pix_fmt
        self._channels = channels

    def __iter__(self) -> Iterator[np.ndarray]:
        """Yields frames until the stream ends; a decode error raises after the last good frame."""
        shape: tuple[int, ...] = (self._info.height, self._info.width)
        if self._channels > 1:
            shape = (*shape, self._channels)
        frame_bytes = int(np.prod(shape))
        command = [
            _tool("ffmpeg"),
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(self._source),
            "-map",
            "0:v:0",
            "-f",
            "rawvideo",
            "-pix_fmt",
            self._pix_fmt,
            "-",
        ]
        process = subprocess.Popen(command, stdout=subprocess.PIPE)  # noqa: S603
        if process.stdout is None:
            msg = "ffmpeg did not open a pipe"
            raise RuntimeError(msg)
        completed = False
        try:
            while True:
                data = process.stdout.read(frame_bytes)
                if len(data) < frame_bytes:
                    completed = True
                    break
                yield np.frombuffer(data, dtype=np.uint8).reshape(shape).copy()
        finally:
            process.stdout.close()
            if not completed:
                process.kill()
            code = process.wait()
        if completed and code != 0:
            msg = f"ffmpeg failed to decode {self._source} (exit {code})"
            raise RuntimeError(msg)


class AlphaWriter:
    """Encodes an alpha matte (one grayscale frame at a time) as a video through FFmpeg."""

    def __init__(self, target: Path, info: VideoInfo, settings: OutputSettings) -> None:
        """Remembers the output file, the frame size and rate, and the encoder settings."""
        self._target = target
        self._info = info
        self._settings = settings
        self._process: subprocess.Popen[bytes] | None = None

    def __enter__(self) -> Self:
        """Starts the encoder."""
        self._target.parent.mkdir(parents=True, exist_ok=True)
        settings = self._settings
        command = [
            _tool("ffmpeg"),
            "-nostdin",
            "-y",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-s",
            f"{self._info.width}x{self._info.height}",
            "-r",
            str(self._info.fps),
            "-i",
            "-",
            "-c:v",
            settings.codec,
            "-preset",
            settings.preset,
            "-crf",
            str(settings.crf),
            "-pix_fmt",
            settings.pix_fmt,
            "-color_range",
            settings.color_range,
            "-movflags",
            "+faststart",
            str(self._target),
        ]
        self._process = subprocess.Popen(command, stdin=subprocess.PIPE)  # noqa: S603
        return self

    def write(self, alpha: np.ndarray) -> None:
        """Appends one (height, width) uint8 frame; 255 is opaque person."""
        if self._process is None or self._process.stdin is None:
            msg = "AlphaWriter must be entered before writing"
            raise RuntimeError(msg)
        self._process.stdin.write(np.ascontiguousarray(alpha, dtype=np.uint8).tobytes())

    def __exit__(self, *_exc: object) -> None:
        """Closes the pipe, waits for the encoder and fails if it did."""
        if self._process is None:
            return
        if self._process.stdin is not None:
            self._process.stdin.close()
        code = self._process.wait()
        if code != 0:
            msg = f"ffmpeg failed to encode {self._target} (exit {code})"
            raise RuntimeError(msg)
