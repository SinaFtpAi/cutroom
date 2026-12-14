"""Reads video frames as 480p BGR arrays through FFmpeg and ffprobe.

The head track runs on the proxy, never on the 4K original: the pipeline
already renders a 480p proxy, and this reader scales any input to 480p
before the detector sees it, so the CPU cost is the same on every host.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass
from fractions import Fraction
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path

    from numpy.typing import NDArray

# Height the detector runs at (constitution C9: analysis runs on proxies).
DEFAULT_PROXY_HEIGHT = 480

# BGR has three bytes per pixel.
BGR_CHANNELS = 3

# Rotation metadata is in degrees; an odd multiple of 90 swaps width and height.
QUARTER_TURN_DEGREES = 90
HALF_TURN_DEGREES = 180


def _tool(name: str) -> str:
    """Returns the path of an FFmpeg tool, or fails with a hint."""
    found = shutil.which(name)
    if found is None:
        msg = f"{name} was not found on PATH. Install FFmpeg first (see docs/setup.md)."
        raise RuntimeError(msg)
    return found


@dataclass(frozen=True)
class VideoInfo:
    """Size and rate of the first video stream, as ffmpeg decodes it."""

    width: int
    height: int
    fps: Fraction


class VideoProbe:
    """Reads the first video stream of a file with ffprobe."""

    def read(self, source: Path) -> VideoInfo:
        """Returns the decoded size (rotation applied) and frame rate."""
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
        result = subprocess.run(command, capture_output=True, text=True, check=True)
        stream: dict[str, object] = json.loads(result.stdout)["streams"][0]
        # Narrowed locals: ffprobe JSON numbers arrive as untyped objects.
        width_value = stream["width"]
        height_value = stream["height"]
        if not isinstance(width_value, int) or not isinstance(height_value, int):
            msg = f"ffprobe reported a non-integer size for {source}"
            raise RuntimeError(msg)
        width, height = width_value, height_value
        rotation = _rotation(stream)
        if rotation % HALF_TURN_DEGREES != 0:
            width, height = height, width
        return VideoInfo(width=width, height=height, fps=Fraction(str(stream["r_frame_rate"])))


def _rotation(stream: dict[str, object]) -> int:
    """Returns the display rotation in degrees, 0 when the stream has none."""
    side_data = stream.get("side_data_list")
    if isinstance(side_data, list):
        for item in side_data:
            if not isinstance(item, dict):
                continue
            rotation = item.get("rotation")
            if isinstance(rotation, (int, float)):
                return int(rotation)
    raw_tags = stream.get("tags")
    if isinstance(raw_tags, dict):
        rotate = raw_tags.get("rotate")
        if isinstance(rotate, str):
            return int(rotate)
    return 0


def proxy_size(width: int, height: int, proxy_height: int) -> tuple[int, int]:
    """Returns the even proxy size that keeps the input aspect at 480p.

    Args:
        width: Input width in pixels.
        height: Input height in pixels.
        proxy_height: Target proxy height.

    Returns:
        Proxy width and height, both even so rawvideo rows never alias.
    """
    if height <= proxy_height:
        scaled_width, scaled_height = width, height
    else:
        scaled_height = proxy_height
        scaled_width = round(width * proxy_height / height)
    return scaled_width + scaled_width % 2, scaled_height + scaled_height % 2


class FrameReader:
    """Decodes a video into BGR frames scaled to the proxy size."""

    def __init__(self, source: Path, info: VideoInfo, proxy_height: int) -> None:
        """Remembers the file and the proxy size."""
        self._source = source
        self.width, self.height = proxy_size(info.width, info.height, proxy_height)

    def frames(self) -> Iterator[NDArray[np.uint8]]:
        """Yields one BGR frame at a time; a decode error raises after the last good frame.

        Mirrors the matte tool's reader (`py/tools/matte/src/matte/video.py`):
        ffmpeg gets ``-nostdin`` and an explicit ``-map 0:v:0``, its stderr
        stays attached so failures stay diagnosable, and a nonzero exit
        after a complete read raises instead of silently truncating the
        track. An early consumer exit kills ffmpeg and waits for it.
        """
        command = [
            _tool("ffmpeg"),
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(self._source),
            "-map",
            "0:v:0",
            "-vf",
            f"scale={self.width}:{self.height}",
            "-pix_fmt",
            "bgr24",
            "-f",
            "rawvideo",
            "-",
        ]
        frame_bytes = self.width * self.height * BGR_CHANNELS
        process = subprocess.Popen(command, stdout=subprocess.PIPE)
        if process.stdout is None:
            msg = "ffmpeg did not open a pipe"
            raise RuntimeError(msg)
        completed = False
        try:
            while True:
                buffer = process.stdout.read(frame_bytes)
                if len(buffer) < frame_bytes:
                    completed = True
                    break
                yield np.frombuffer(buffer, dtype=np.uint8).reshape(
                    self.height, self.width, BGR_CHANNELS
                )
        finally:
            process.stdout.close()
            if not completed:
                process.kill()
            code = process.wait()
        if completed and code != 0:
            msg = f"ffmpeg failed to decode {self._source} (exit {code})"
            raise RuntimeError(msg)
