"""FFmpeg chroma key engine (task P8.07 part c): backdrop shots need no model.

For a solid green or blue backdrop, ffmpeg's ``chromakey`` filter plus a
``despill`` pass writes the same grayscale alpha video the BiRefNet engines
write (backdrop transparent, person opaque), at CPU cost only and without
the ML stack. The behaviour follows Studio's ``matte key`` tool
(``ST-10:system/tools/matte/src/matte/keying.py``): named colours map to an
ffmpeg hex colour and a despill screen type, custom ``0xRRGGBB`` colours
get no despill because there is no known screen to spill from.

This module imports no torch and no cv2, so the ``key`` engine runs on a
machine with only ffmpeg and the light mattehq dependencies.
"""

from __future__ import annotations

import shutil
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

from mattehq.mattehq import MatteRunReport, probe

__all__ = ["normalize_color", "run_chroma_key"]

_HEX_COLOR_LENGTH: int = 8
"""Length of a ``0xRRGGBB`` colour: prefix plus six hex digits."""

_NAMED_COLORS: dict[str, tuple[str, str]] = {
    "green": ("0x00FF00", "green"),
    "blue": ("0x0000FF", "blue"),
}
"""Named backdrops and the ffmpeg despill screen type matching each."""


def normalize_color(color: str) -> tuple[str, str | None]:
    """Map a key colour name to an ffmpeg colour and an optional despill type.

    Args:
        color: ``green``, ``blue`` (any case), or a ``0xRRGGBB`` hex colour.

    Returns:
        The hex colour for the ``chromakey`` filter and the despill screen
        type (``green`` or ``blue``), or None for a custom colour.

    Raises:
        ValueError: When the colour is none of the accepted forms.
    """
    named = _NAMED_COLORS.get(color.lower())
    if named is not None:
        return named
    if color.lower().startswith("0x") and len(color) == _HEX_COLOR_LENGTH:
        try:
            int(color, 16)  # ``int(..., 16)`` also accepts the ``0x`` prefix.
        except ValueError:
            pass
        else:
            return color.lower(), None
    msg = f"bad key color {color!r}: use green, blue or 0xRRGGBB"
    raise ValueError(msg)


def _tool(name: str) -> str:
    """Return the path of an ffmpeg-family tool, failing with a plain hint.

    Args:
        name: Tool name to find on PATH, such as ``ffmpeg``.

    Returns:
        The resolved tool path.

    Raises:
        RuntimeError: When the tool is not on PATH.
    """
    found = shutil.which(name)
    if found is None:
        msg = f"{name} was not found on PATH. Install FFmpeg first (see the mattehq README)."
        raise RuntimeError(msg)
    return found


def run_chroma_key(
    source: Path,
    output: Path,
    *,
    color: str = "green",
    similarity: float = 0.3,
    blend: float = 0.1,
    start_seconds: float = 0.0,
    duration_seconds: float | None = None,
    log: Callable[[str], None] | None = None,
) -> MatteRunReport:
    """Key ``source`` against a solid backdrop into the usual alpha video.

    ``chromakey`` makes near-backdrop pixels transparent (alpha 0), the
    alpha plane is extracted as the grayscale matte, and despill runs
    before extraction so the backdrop colour does not fringe the subject
    in later recomposites. Encoding matches the BiRefNet alpha output
    (libx264, CRF 10, full range) so either engine feeds the compositor.

    Args:
        source: Input video with a solid green, blue, or custom backdrop.
        output: Alpha video to write.
        color: ``green``, ``blue``, or ``0xRRGGBB``.
        similarity: How close to the colour a pixel may be and still clear
            (above 0, at most 1; 0.3 keys a lit backdrop without eating the
            subject, following Studio ``matte key``).
        blend: Soft edge width at the key (0 to 1; 0.1 avoids a hard fringe).
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to key, or None for the rest.
        log: Progress sink for human lines. Defaults to ``print``.

    Returns:
        Frames keyed (from the container or the trimmed span), wall
        seconds, and device ``cpu`` with engine ``key``.

    Raises:
        ValueError: When similarity or blend is out of range, or the colour
            is bad.
        RuntimeError: When ffmpeg is missing or fails.
    """
    if not 0 < similarity <= 1:
        msg = f"similarity must be above 0 and at most 1, got {similarity}"
        raise ValueError(msg)
    if not 0 <= blend <= 1:
        msg = f"blend must be between 0 and 1, got {blend}"
        raise ValueError(msg)
    emit = log if log is not None else print
    hex_color, despill_type = normalize_color(color)
    info = probe(source)

    # chromakey makes the backdrop transparent; despill removes its colour
    # spill from the subject edge; alphaextract writes that alpha as the
    # grayscale matte. ``format=rgba`` before alphaextract lets every
    # ffmpeg build negotiate the alpha plane (Studio matte key note).
    filters = f"format=rgba,chromakey={hex_color}:{similarity}:{blend}"
    if despill_type is not None:
        filters += f",despill=type={despill_type}"
    filters += ",format=rgba,alphaextract,format=gray"

    trim = ["-ss", f"{start_seconds}"]
    if duration_seconds is not None:
        trim += ["-t", f"{duration_seconds}"]
    output.parent.mkdir(parents=True, exist_ok=True)
    command = [
        _tool("ffmpeg"),
        "-nostdin",
        "-v",
        "error",
        "-y",
        *trim,
        "-i",
        str(source),
        "-vf",
        filters,
        "-c:v",
        "libx264",
        "-crf",
        "10",
        "-pix_fmt",
        "yuv420p",
        "-color_range",
        "pc",
        "-an",
        str(output),
    ]
    emit(f"chroma key {color} on {info.width}x{info.height} @ {float(info.fps):.3f} fps")
    started = time.perf_counter()
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    seconds = time.perf_counter() - started
    if result.returncode != 0:
        msg = f"ffmpeg chroma key failed: {result.stderr.strip()}"
        raise RuntimeError(msg)

    frames = info.frame_count
    if duration_seconds is not None:
        span = round(duration_seconds * float(info.fps))
        frames = span if frames is None else min(frames, span)
    if frames is None:
        frames = 0
    emit(f"{frames} frames in {seconds:.2f} s -> {output}")
    return MatteRunReport(frames=frames, seconds=seconds, device="cpu", engine="key")
