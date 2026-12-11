"""Colour probing and region measurement for the grade tool (task P4.05).

This is the grade_check half of the port: Studio's ``grade_check.py``
read colour metadata with ffprobe, described the expected technical
transform per transfer family, and measured cropped ``signalstats``
regions normalised across bit depths. Those behaviours keep their
Studio shapes here; the input-colour detection adds the media
probe's rule (an Apple Log tag proves Apple Log, a bare log hint
stays undetectable) so ``auto`` never guesses a camera log curve.
"""

import json
import re
import subprocess
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Final, Literal

import numpy as np

__all__ = [
    "ColorMetadata",
    "InputColourError",
    "RegionStats",
    "crop_pixels",
    "detect_input_colour",
    "expected_transform",
    "has_audio_stream",
    "measure_region",
    "media_duration_seconds",
    "probe_color",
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

InputColour = Literal["rec709", "hlg", "apple-log"]
"""Input colour kinds the grade operation accepts after detection."""


class InputColourError(ValueError):
    """Raised when auto-detection cannot name the input colour kind.

    The grade handler turns this into the CR-E3401 error finding so
    the user sets ``input`` explicitly instead of the tool guessing
    between camera log curves it cannot tell apart.
    """


@dataclass(frozen=True)
class ColorMetadata:
    """Color signaling and stream dimensions read from FFprobe.

    Attributes:
        width: Display picture width in pixels (rotation applied,
            matching what ffmpeg autorotates to on decode).
        height: Display picture height in pixels (rotation applied).
        pixel_format: Decoded pixel format name.
        color_range: Colour range tag, or ``unknown``.
        color_space: Colour space (matrix) tag, or ``unknown``.
        color_transfer: Transfer tag, or ``unknown``.
        color_primaries: Primaries tag, or ``unknown``.
        bit_depth: Component bit depth of the pixel format.
        expected_transform: Technical transform grade_check expects.
        tags: Stream and format metadata tags, lowercased keys kept
            as reported; the Apple Log detection reads them.
        rotation: Display rotation normalised to 0..359 degrees;
            0 when the stream stores none.
    """

    width: int
    height: int
    pixel_format: str
    color_range: str
    color_space: str
    color_transfer: str
    color_primaries: str
    bit_depth: int
    expected_transform: str
    tags: dict[str, str] = field(default_factory=dict)
    rotation: int = 0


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


def metadata_report(metadata: ColorMetadata, path: Path) -> dict[str, object]:
    """Build the report row for one probed file, as grade_check printed it.

    Args:
        metadata: Probed colour metadata.
        path: File the metadata came from.

    Returns:
        JSON-ready dict with the file path first.
    """
    return {"file": str(path), **asdict(metadata)}


def _run_media(args: list[str], path: Path) -> str:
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


def expected_transform(
    transfer: str, primaries: str, color_range: str, tags: dict[str, object]
) -> str:
    """Describe the expected technical grade transform from FFprobe metadata.

    Args:
        transfer: Colour transfer tag.
        primaries: Colour primaries tag.
        color_range: Colour range tag.
        tags: Stream and format tags to search for camera log hints.

    Returns:
        The transform description grade_check printed for the file.
    """
    tag_blob = " ".join(f"{key}={value}" for key, value in tags.items()).lower()
    if transfer == "arib-std-b67":
        return (
            "HLG (BT.2100 arib-std-b67): linearize HLG OETF and tone-map "
            "with highlight shoulder to BT.709 tv"
        )
    if transfer == "smpte2084":
        return "PQ (BT.2100 smpte2084): linearize PQ EOTF and tone-map to BT.709 tv"
    log_hint = (
        "apple log" in tag_blob or "slog" in tag_blob or "vlog" in tag_blob
        or "log" in transfer.lower()
    )
    if log_hint:
        return f"Camera Log ({transfer}): apply camera Log-to-linear LUT and tone-map to BT.709 tv"
    if transfer == "bt709":
        return (
            f"Rec.709 SDR (bt709, primaries={primaries}, range={color_range}): "
            "verify tv range (16-235) and exposure"
        )
    return (
        f"Untagged/custom transfer ({transfer}, primaries={primaries}, "
        f"range={color_range}): confirm source profile"
    )


def _pixel_format_bit_depth(path: Path, pixel_format: str) -> int:
    """Query FFprobe for the component bit depth of a decoded pixel format.

    Args:
        path: Media file the format was read from.
        pixel_format: Decoded pixel format name.

    Returns:
        Component bit depth, or 8 when unreported.
    """
    output = _run_media(["ffprobe", "-v", "error", "-show_pixel_formats", "-of", "json"], path)
    payload = json.loads(output)
    formats = payload.get("pixel_formats") if isinstance(payload, dict) else None
    if isinstance(formats, list):
        for layout in formats:
            if isinstance(layout, dict) and layout.get("name") == pixel_format:
                components = layout.get("components")
                if isinstance(components, list) and components and isinstance(components[0], dict):
                    depth = components[0].get("bit_depth")
                    if isinstance(depth, int) and depth >= 8:
                        return depth
    return 8


def _display_rotation(stream: dict[str, object], tags: dict[str, object]) -> int:
    """Read the display rotation normalised to 0..359 degrees.

    Side-data display matrix wins (the shape Blackmagic and phone
    MOV files probe as); the legacy stream ``rotate`` tag is the
    fallback, matching the TS media probe's order. A quarter turn
    matters because ffmpeg autorotates on decode: every consumer of
    the probed size (encode threads, matte skin region) must judge
    the display size, not the coded size.

    Args:
        stream: First video stream dict from ffprobe JSON.
        tags: Merged stream and format tags.

    Returns:
        Normalised rotation in degrees, 0 when none is stored.
    """
    raw: object = None
    side_data = stream.get("side_data_list")
    if isinstance(side_data, list):
        for entry in side_data:
            if isinstance(entry, dict) and "rotation" in entry:
                raw = entry["rotation"]
    if raw is None:
        raw = tags.get("rotate")
    if isinstance(raw, bool):
        return 0
    if isinstance(raw, int):
        return raw % 360
    if isinstance(raw, float):
        return int(raw) % 360
    if isinstance(raw, str):
        try:
            return int(raw) % 360
        except ValueError:
            return 0
    return 0


def probe_color(path: Path) -> ColorMetadata:
    """Read color metadata and display dimensions of the first stream.

    Width and height are the display size with rotation applied,
    because the grade encode autorotates by default (no
    ``-noautorotate``): skin regions and the 4K thread rule judge
    the autorotated picture, exactly as the mattehq probe swaps
    quarter-turn dims.

    Args:
        path: Video file to probe.

    Returns:
        The colour metadata of its first video stream.
    """
    if not path.is_file():
        raise ValueError(f"video file not found: {path}")
    output = _run_media(
        [
            "ffprobe", "-v", "error", "-protocol_whitelist", LOCAL_PROTOCOLS,
            "-select_streams", "V:0",
            "-show_entries",
            "stream=width,height,pix_fmt,bits_per_raw_sample,color_range,color_space,"
            "color_transfer,color_primaries:stream_side_data=rotation:"
            "stream_tags:format_tags",
            "-of", "json", str(path),
        ],
        path,
    )
    payload = json.loads(output)
    streams = payload.get("streams") if isinstance(payload, dict) else None
    if not isinstance(streams, list) or not streams:
        raise ValueError(f"no video stream in {path}")
    stream = streams[0]
    pixel_format = str(stream["pix_fmt"])
    color_range = str(stream.get("color_range") or "unknown")
    color_space = str(stream.get("color_space") or "unknown")
    color_transfer = str(stream.get("color_transfer") or "unknown")
    color_primaries = str(stream.get("color_primaries") or "unknown")

    tags: dict[str, object] = {}
    container = payload.get("format") if isinstance(payload.get("format"), dict) else {}
    if isinstance(container.get("tags"), dict):
        tags.update(container["tags"])
    if isinstance(stream.get("tags"), dict):
        tags.update(stream["tags"])

    bit_depth = _pixel_format_bit_depth(path, pixel_format)
    raw_bits = stream.get("bits_per_raw_sample")
    if bit_depth == 8 and isinstance(raw_bits, (int, str)) and str(raw_bits).isdigit():
        parsed_bits = int(raw_bits)
        if parsed_bits >= 8:
            bit_depth = parsed_bits

    rotation = _display_rotation(stream, tags)
    coded_width = int(stream["width"])
    coded_height = int(stream["height"])
    # ffmpeg autorotates quarter-turn sources on decode, so the
    # display size swaps coded width and height at 90 or 270 degrees.
    if rotation in (90, 270):
        coded_width, coded_height = coded_height, coded_width
    return ColorMetadata(
        width=coded_width,
        height=coded_height,
        pixel_format=pixel_format,
        color_range=color_range,
        color_space=color_space,
        color_transfer=color_transfer,
        color_primaries=color_primaries,
        bit_depth=bit_depth,
        expected_transform=expected_transform(color_transfer, color_primaries, color_range, tags),
        tags={key: str(value) for key, value in tags.items()},
        rotation=rotation,
    )


def detect_input_colour(metadata: ColorMetadata) -> InputColour:
    """Name the input colour kind for ``input: auto`` grading.

    Follows grade_check's transform order with the media probe's
    Apple Log rule: only an Apple Log tag proves Apple Log; a bare
    log hint (an S-Log or V-Log tag, or a log transfer) stays
    undetectable rather than guessing a camera curve.

    Args:
        metadata: Probed colour metadata of the input.

    Returns:
        The detected input colour kind.

    Raises:
        InputColourError: When the kind cannot be determined or is
            unsupported (PQ), so the caller can report CR-E3401.
    """
    transfer = metadata.color_transfer.lower()
    tag_blob = " ".join(f"{key}={value}" for key, value in metadata.tags.items()).lower()
    if transfer == "arib-std-b67":
        return "hlg"
    if transfer == "smpte2084":
        raise InputColourError(
            "Input colour transfer smpte2084 (PQ) is not supported by the grade operation; "
            "convert the footage to Rec.709, HLG or Apple Log first."
        )
    if "apple log" in tag_blob:
        return "apple-log"
    # Bare log hint (media probe rule): an S-Log/V-Log tag or a log
    # transfer on an otherwise Rec.709-tagged file must not silently
    # grade as Rec.709; the caller reports CR-E3401 instead. The
    # compact blob drops separators so "S-Log3" matches "slog".
    compact_blob = "".join(character for character in tag_blob if character.isalnum())
    if "slog" in compact_blob or "vlog" in compact_blob or "log" in transfer:
        raise InputColourError(
            "Input colour has a camera log hint "
            f"(transfer={metadata.color_transfer}, primaries={metadata.color_primaries}) "
            "but no proven Apple Log tag, so its log curve cannot be detected; "
            "set the grade input explicitly to rec709, hlg or apple-log."
        )
    if transfer == "bt709":
        return "rec709"
    raise InputColourError(
        "Input colour could not be detected from the file tags "
        f"(transfer={metadata.color_transfer}, primaries={metadata.color_primaries}); "
        "set the grade input explicitly to rec709, hlg or apple-log."
    )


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
    path: Path, timestamp: float, crop_px: tuple[int, int, int, int], bit_depth: int = 8
) -> RegionStats:
    """Run signalstats on one cropped frame at the requested timestamp.

    Stats are normalised to 8-bit 0..255 so an 8-bit and a 10-bit
    encode of the same grey measure alike (the grade_check rule).

    Args:
        path: Video file to measure.
        timestamp: Frame time in seconds.
        crop_px: (x, y, width, height) crop in pixels.
        bit_depth: Component bit depth of the source.

    Returns:
        The normalised region statistics.
    """
    x, y, w, h = crop_px
    stdout = _run_media(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", LOCAL_PROTOCOLS,
            "-threads", "2", "-ss", f"{timestamp:.6f}", "-i", str(path),
            "-vf", f"crop={w}:{h}:{x}:{y},signalstats,metadata=mode=print:file=-",
            "-frames:v", "1", "-an", "-f", "null", "-",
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


def media_duration_seconds(path: Path) -> float:
    """Read the container duration in seconds, or 0 when unreported.

    Args:
        path: Media file to probe.

    Returns:
        Duration in seconds.
    """
    output = _run_media(
        [
            "ffprobe", "-v", "error", "-protocol_whitelist", LOCAL_PROTOCOLS,
            "-show_entries", "format=duration", "-of", "json", str(path),
        ],
        path,
    )
    payload = json.loads(output)
    container = payload.get("format") if isinstance(payload, dict) else None
    if isinstance(container, dict):
        raw = container.get("duration")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool):
            return float(raw)
        if isinstance(raw, str):
            try:
                return float(raw)
            except ValueError:
                return 0.0
    return 0.0


def has_audio_stream(path: Path) -> bool:
    """Report whether the file carries at least one audio stream.

    Args:
        path: Media file to probe.

    Returns:
        True when an audio stream exists.
    """
    output = _run_media(
        [
            "ffprobe", "-v", "error", "-protocol_whitelist", LOCAL_PROTOCOLS,
            "-select_streams", "a:0", "-show_entries", "stream=codec_type",
            "-of", "json", str(path),
        ],
        path,
    )
    payload = json.loads(output)
    streams = payload.get("streams") if isinstance(payload, dict) else None
    return isinstance(streams, list) and bool(streams)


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
            "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", LOCAL_PROTOCOLS,
            "-threads", "2", "-ss", f"{timestamp:.6f}", "-i", str(matte_path),
            "-vf", f"scale={width}:{height},format=gray",
            "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-",
        ],
        capture_output=True, check=False,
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


def write_scope_still(path: Path, timestamp: float, out_path: Path) -> None:
    """Render a side-by-side waveform and vectorscope still for human inspection.

    Args:
        path: Video file to render the scopes from.
        timestamp: Frame time in seconds.
        out_path: Destination PNG path.
    """
    out_path.parent.mkdir(parents=True, exist_ok=True)
    _run_media(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", LOCAL_PROTOCOLS,
            "-threads", "2", "-ss", f"{timestamp:.6f}", "-i", str(path),
            "-filter_complex",
            "[0:v]split=2[a][b];"
            "[a]waveform=filter=lowpass:scale=ire:graticule=green,scale=512:256[w];"
            "[b]vectorscope=mode=color3:graticule=green,scale=256:256[v];"
            "[w][v]hstack=inputs=2",
            "-frames:v", "1", "-y", str(out_path),
        ],
        path,
    )
