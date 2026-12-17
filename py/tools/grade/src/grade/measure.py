"""Region measurement for the grade tool (task P4.05).

Split out of ``probe.py`` (review P4.05 finding 10): this module
owns measuring a cropped region of an already-graded file (the
grade_check half of the port) and deriving a skin region from a
matte frame. It also owns the shared ffmpeg/ffprobe runner and the
local-file protocol whitelist, because measurement is their main
user and the probe imports them from here.
"""

import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import numpy as np

__all__ = [
    "LOCAL_PROTOCOLS",
    "STAT_PATTERNS",
    "RegionStats",
    "crop_pixels",
    "measure_region",
    "run_media",
    "skin_region_from_matte",
    "write_scope_still",
]

LOCAL_PROTOCOLS: Final = "file,pipe"
"""Protocols ffmpeg may open for local fixture and reel files."""

STAT_PATTERNS: Final = {
    "yavg": re.compile(r"lavfi\.signalstats\.YAVG=([0-9]+(?:\.[0-9]+)?)"),
    "uavg": re.compile(r"lavfi\.signalstats\.UAVG=([0-9]+(?:\.[0-9]+)?)"),
    "vavg": re.compile(r"lavfi\.signalstats\.VAVG=([0-9]+(?:\.[0-9]+)?)"),
    "satavg": re.compile(r"lavfi\.signalstats\.SATAVG=([0-9]+(?:\.[0-9]+)?)"),
    "ymin": re.compile(r"lavfi\.signalstats\.YMIN=([0-9]+(?:\.[0-9]+)?)"),
    "ymax": re.compile(r"lavfi\.signalstats\.YMAX=([0-9]+(?:\.[0-9]+)?)"),
}
"""signalstats keys measured per region, as grade_check read them."""


@dataclass(frozen=True)
class RegionStats:
    """Signalstats summary for one normalized region at a given timestamp.

    Attributes:
        yavg: Mean luma, normalised to 8-bit 0..255.
        uavg: Mean chroma U, normalised to 8-bit 0..255.
        vavg: Mean chroma V, normalised to 8-bit 0..255.
        satavg: Mean saturation, normalised to 8-bit 0..255.
        ymin: Minimum luma, normalised to 8-bit 0..255.
        ymax: Maximum luma, normalised to 8-bit 0..255.
    """

    yavg: float
    uavg: float
    vavg: float
    satavg: float
    ymin: float
    ymax: float


def run_media(args: list[str], path: Path) -> str:
    """Run FFprobe/FFmpeg and raise ValueError with input context on failure.

    Args:
        args: Full argument list including the executable.
        path: Media path named in the failure.

    Returns:
        The command's stdout text.
    """
    result = subprocess.run(args, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        detail = result.stderr.strip() or f"exit {result.returncode}"
        raise ValueError(f"{args[0]} failed for {path}: {detail}")
    return result.stdout


def crop_pixels(
    norm_rect: tuple[float, float, float, float], width: int, height: int
) -> tuple[int, int, int, int]:
    """Convert a normalized [0, 1] rectangle into even pixel bounds within the frame.

    Args:
        norm_rect: (x, y, width, height) normalized to the frame.
        width: Frame width in pixels.
        height: Frame height in pixels.

    Returns:
        (x, y, width, height) in even pixels inside the frame.
    """
    nx, ny, nw, nh = norm_rect
    x = max(0, min(width - 2, (round(nx * width) // 2) * 2))
    y = max(0, min(height - 2, (round(ny * height) // 2) * 2))
    w = max(2, min(width - x, (round(nw * width) // 2) * 2))
    h = max(2, min(height - y, (round(nh * height) // 2) * 2))
    return x, y, w, h


def measure_region(
    path: Path,
    timestamp: float,
    crop_px: tuple[int, int, int, int],
    bit_depth: int = 8,
    *,
    video_stream_index: int | None = None,
) -> RegionStats:
    """Run signalstats on one cropped frame at the requested timestamp.

    Stats are normalised to 8-bit 0..255 so an 8-bit and a 10-bit
    encode of the same grey measure alike (the grade_check rule).

    Args:
        path: Video file to measure.
        timestamp: Frame time in seconds.
        crop_px: (x, y, width, height) crop in pixels.
        bit_depth: Component bit depth of the source.
        video_stream_index: Absolute index of the probed picture
            stream to measure; None lets ffmpeg pick its default.

    Returns:
        The normalised region statistics.
    """
    x, y, w, h = crop_px
    stream_map: list[str] = (
        [] if video_stream_index is None else ["-map", f"0:{video_stream_index}"]
    )
    stdout = run_media(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-threads",
            "2",
            "-ss",
            f"{timestamp:.6f}",
            "-i",
            str(path),
            *stream_map,
            "-vf",
            f"crop={w}:{h}:{x}:{y},signalstats,metadata=mode=print:file=-",
            "-frames:v",
            "1",
            "-an",
            "-f",
            "null",
            "-",
        ],
        path,
    )
    scale = 255.0 / ((1 << bit_depth) - 1) if bit_depth > 8 else 1.0
    values: dict[str, float] = {}
    for key, pattern in STAT_PATTERNS.items():
        match = pattern.search(stdout)
        if not match:
            raise ValueError(f"missing signalstats {key} at {timestamp}s in {path}")
        values[key] = round(float(match.group(1)) * scale, 3)
    return RegionStats(**values)


def skin_region_from_matte(
    matte_path: Path, timestamp: float, width: int, height: int
) -> tuple[float, float, float, float]:
    """Derive the skin region from a person matte frame's head box.

    The matte is decoded at the video size and the bounding box of
    its bright pixels (the person) is shrunk to the head area: the
    centred 40 percent of the box width over its top 35 percent of
    height. This is the matte half of the task's "from the matte or
    a centre box" skin rule; the centre box is the no-matte fallback
    the grade handler applies instead.

    Args:
        matte_path: Matte (alpha) video file.
        timestamp: Frame time in seconds to read the matte at.
        width: Video frame width in pixels.
        height: Video frame height in pixels.

    Returns:
        Normalized (x, y, width, height) skin region inside the frame.

    Raises:
        ValueError: When the matte frame has no bright pixels.
    """
    result = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-threads",
            "2",
            "-ss",
            f"{timestamp:.6f}",
            "-i",
            str(matte_path),
            "-vf",
            f"scale={width}:{height},format=gray",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-",
        ],
        capture_output=True,
        check=False,
    )
    expected = width * height
    if result.returncode != 0 or len(result.stdout) < expected:
        detail = result.stderr.decode("utf-8", "replace").strip() or f"exit {result.returncode}"
        raise ValueError(f"ffmpeg failed for {matte_path}: {detail}")
    frame = np.frombuffer(result.stdout[:expected], dtype=np.uint8).reshape(height, width)
    bright_rows, bright_cols = np.nonzero(frame > 127)
    if bright_cols.size == 0:
        raise ValueError(f"matte frame has no person pixels at {timestamp}s in {matte_path}")
    box_x, box_x1 = int(bright_cols.min()), int(bright_cols.max())
    box_y, box_y1 = int(bright_rows.min()), int(bright_rows.max())
    box_w = max(1, box_x1 - box_x + 1)
    box_h = max(1, box_y1 - box_y + 1)
    head_x = box_x + 0.30 * box_w
    head_w = 0.40 * box_w
    head_y = float(box_y)
    head_h = 0.35 * box_h
    return (head_x / width, head_y / height, head_w / width, head_h / height)


def write_scope_still(
    path: Path, timestamp: float, out_path: Path, *, video_stream_index: int | None = None
) -> None:
    """Render a side-by-side waveform and vectorscope still for human inspection.

    Args:
        path: Video file to render the scopes from.
        timestamp: Frame time in seconds.
        out_path: Destination PNG path.
        video_stream_index: Absolute index of the probed picture
            stream to render; None uses the first video stream.
    """
    video_label = "0:v" if video_stream_index is None else f"0:{video_stream_index}"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    run_media(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-threads",
            "2",
            "-ss",
            f"{timestamp:.6f}",
            "-i",
            str(path),
            "-filter_complex",
            f"[{video_label}]split=2[a][b];"
            "[a]waveform=filter=lowpass:scale=ire:graticule=green,scale=512:256[w];"
            "[b]vectorscope=mode=color3:graticule=green,scale=256:256[v];"
            "[w][v]hstack=inputs=2",
            "-frames:v",
            "1",
            "-y",
            str(out_path),
        ],
        path,
    )
