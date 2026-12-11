"""Colour probing for the grade tool (task P4.05).

This is the detection half of the grade_check port: Studio's
``grade_check.py`` read colour metadata with ffprobe and described
the expected technical transform per transfer family; those
behaviours keep their Studio shapes here. Region measurement lives
in ``grade.measure``, display-rotation reading in
``grade.rotation`` and input-colour detection in ``grade.detect``
(split out in review P4.05 finding 10); all three are re-exported
here so existing imports from ``grade.probe`` keep working.
"""

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path

from grade.detect import (
    InputColour,
    InputColourError,
    detect_input_colour,
    expected_transform,
)
from grade.measure import (
    LOCAL_PROTOCOLS,
    STAT_PATTERNS,
    RegionStats,
    crop_pixels,
    measure_region,
    run_media,
    skin_region_from_matte,
    write_scope_still,
)
from grade.rotation import display_rotation

__all__ = [
    "LOCAL_PROTOCOLS",
    "STAT_PATTERNS",
    "ColorMetadata",
    "InputColour",
    "InputColourError",
    "RegionStats",
    "crop_pixels",
    "detect_input_colour",
    "display_rotation",
    "expected_transform",
    "first_audio_codec",
    "has_audio_stream",
    "measure_region",
    "media_duration_seconds",
    "metadata_report",
    "probe_color",
    "skin_region_from_matte",
    "write_scope_still",
]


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
        tags: Stream and format metadata tags with lowercased keys;
            the Apple Log detection reads them.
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


def metadata_report(metadata: ColorMetadata, path: Path) -> dict[str, object]:
    """Build the report row for one probed file, as grade_check printed it.

    Args:
        metadata: Probed colour metadata.
        path: File the metadata came from.

    Returns:
        JSON-ready dict with the file path first.
    """
    return {"file": str(path), **asdict(metadata)}


def _pixel_format_bit_depth(path: Path, pixel_format: str) -> int:
    """Query FFprobe for the component bit depth of a decoded pixel format.

    Args:
        path: Media file the format was read from.
        pixel_format: Decoded pixel format name.

    Returns:
        Component bit depth, or 8 when unreported.
    """
    output = run_media(["ffprobe", "-v", "error", "-show_pixel_formats", "-of", "json"], path)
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


def probe_color(path: Path) -> ColorMetadata:
    """Read color metadata and display dimensions of the first stream.

    Width and height are the display size with rotation applied,
    because the grade encode autorotates by default (no
    ``-noautorotate``): skin regions and the 4K thread rule judge
    the autorotated picture, exactly as the mattehq probe swaps
    quarter-turn dims. Tag keys are lowercased on the way in,
    because containers disagree about case (Matroska stores
    ``ROTATE``) and every tag reader here expects ``rotate``.

    Args:
        path: Video file to probe.

    Returns:
        The colour metadata of its first video stream.
    """
    if not path.is_file():
        raise ValueError(f"video file not found: {path}")
    output = run_media(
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
        tags.update({str(key).lower(): value for key, value in container["tags"].items()})
    if isinstance(stream.get("tags"), dict):
        tags.update({str(key).lower(): value for key, value in stream["tags"].items()})

    bit_depth = _pixel_format_bit_depth(path, pixel_format)
    raw_bits = stream.get("bits_per_raw_sample")
    if bit_depth == 8 and isinstance(raw_bits, (int, str)) and str(raw_bits).isdigit():
        parsed_bits = int(raw_bits)
        if parsed_bits >= 8:
            bit_depth = parsed_bits

    rotation = display_rotation(stream, tags)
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


def media_duration_seconds(path: Path) -> float:
    """Read the container duration in seconds, or 0 when unreported.

    Args:
        path: Media file to probe.

    Returns:
        Duration in seconds.
    """
    output = run_media(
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


def first_audio_codec(path: Path) -> str | None:
    """Read the codec name of the first audio stream, if one exists.

    The grade encode branches on this: an MP4-native AAC stream can
    be copied losslessly, while MOV-native codecs such as PCM can
    fail in ffmpeg's MP4 muxer when copied and must be re-encoded
    instead (review P4.05 finding 5).

    Args:
        path: Media file to probe.

    Returns:
        The first audio stream's codec name, or None when the file
        carries no audio stream.
    """
    output = run_media(
        [
            "ffprobe", "-v", "error", "-protocol_whitelist", LOCAL_PROTOCOLS,
            "-select_streams", "a:0", "-show_entries", "stream=codec_name",
            "-of", "json", str(path),
        ],
        path,
    )
    payload = json.loads(output)
    streams = payload.get("streams") if isinstance(payload, dict) else None
    if isinstance(streams, list) and streams and isinstance(streams[0], dict):
        codec_name = streams[0].get("codec_name")
        if isinstance(codec_name, str) and codec_name:
            return codec_name
    return None


def has_audio_stream(path: Path) -> bool:
    """Report whether the file carries at least one audio stream.

    Args:
        path: Media file to probe.

    Returns:
        True when an audio stream exists.
    """
    return first_audio_codec(path) is not None
