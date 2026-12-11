"""Export-QA checks against the delivery profile (task P3.09).

This module is the bridge port of Studio's
``system/studio/tools/export_qa.py``: the same checks in the same
spirit - container and streams, video codec, displayed resolution
and orientation, frame rate, pixel format, colour tags, head and
tail black or frozen frames, the audio stream, and integrated
loudness and true peak. It answers "is this file ready to deliver"
with a named check list; mapping failed checks to bridge findings
lives in :mod:`export_qa.cutroom_node`, so the check logic stays
usable (and testable with a fake command runner) without the
bridge envelope.

Both FFprobe and FFmpeg run as separate programs (constitution C6)
and only local files are read (``-protocol_whitelist file,pipe``).
"""

import json
import re
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Final

__all__ = [
    "Check",
    "CommandRunner",
    "ExportTarget",
    "QaToolError",
    "run_export_checks",
]

#: Runs one media command and captures its text output.
CommandRunner = Callable[[list[str]], subprocess.CompletedProcess[str]]

LOCAL_PROTOCOLS: Final = "file,pipe"
"""Protocols FFprobe and FFmpeg may open; network protocols stay shut."""

FPS_TOLERANCE: Final = 0.01
"""Allowed distance between the probed and expected frame rates."""

QUARTER_TURN_DEGREES: Final = 90
"""Rotation residue at which displayed width and height swap."""

BLACK_PIXEL_THRESHOLD: Final[float] = 0.10
"""Blackdetect pixel threshold of the Studio gate (unchanged)."""

BLACK_MINIMUM_SECONDS: Final[float] = 0.10
"""Shortest black interval the head/tail scan reports (Studio gate)."""

FREEZE_NOISE_THRESHOLD: Final[float] = 0.003
"""Freezedetect noise threshold of the Studio gate (unchanged)."""

FREEZE_MINIMUM_SECONDS: Final[float] = 0.50
"""Shortest frozen interval the head/tail scan reports (Studio gate)."""

INTEGRATED_LOUDNESS_RE: Final[re.Pattern[str]] = re.compile(
    r"Integrated loudness:.*?I:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*LUFS",
    re.DOTALL,
)
"""Ebur128 summary line carrying the integrated loudness (Studio gate)."""

TRUE_PEAK_RE: Final[re.Pattern[str]] = re.compile(
    r"True peak:.*?Peak:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dBFS",
    re.DOTALL,
)
"""Ebur128 summary line carrying the true peak (Studio gate)."""

BLACK_INTERVAL_RE: Final[re.Pattern[str]] = re.compile(
    r"black_start:\s*([0-9]+(?:\.[0-9]+)?).*?black_end:\s*([0-9]+(?:\.[0-9]+)?)",
    re.DOTALL,
)
"""Blackdetect interval lines from the head/tail scan."""

FREEZE_INTERVAL_RE: Final[re.Pattern[str]] = re.compile(
    r"freeze_start:\s*([0-9]+(?:\.[0-9]+)?).*?freeze_end:\s*([0-9]+(?:\.[0-9]+)?)",
    re.DOTALL,
)
"""Freezedetect interval lines from the head/tail scan."""


class QaToolError(Exception):
    """A tool or input problem that stops the check before it can decide."""


@dataclass(frozen=True)
class ExportTarget:
    """The delivery profile an export is checked against.

    Attributes:
        width: Expected displayed width in pixels.
        height: Expected displayed height in pixels.
        fps: Expected frame rate.
        pixel_format: Expected pixel format, such as yuv420p.
        video_codec: Expected video codec name.
        audio_codec: Expected audio codec name.
        sample_rate: Expected audio sample rate in Hz.
        channels: Expected audio channel count.
        loudness: Expected integrated loudness in LUFS.
        loudness_tolerance: Allowed distance from the loudness target in LU.
        true_peak_max: The highest allowed true peak in dBTP.
        head_tail_seconds: Seconds at each end checked for black/frozen frames.
    """

    width: int = 1080
    height: int = 1920
    fps: float = 30.0
    pixel_format: str = "yuv420p"
    video_codec: str = "h264"
    audio_codec: str = "aac"
    sample_rate: int = 48_000
    channels: int = 2
    loudness: float = -14.0
    loudness_tolerance: float = 1.0
    true_peak_max: float = -1.0
    head_tail_seconds: float = 0.5


@dataclass(frozen=True)
class Check:
    """One named check result.

    Attributes:
        name: The short check name, stable in the report.
        ok: Whether the file satisfies the check.
        detail: The measured values and the expectation, in one line.
        hard: Whether a failure makes the export invalid.
    """

    name: str
    ok: bool
    detail: str
    hard: bool = True


def _run_command(command: list[str]) -> subprocess.CompletedProcess[str]:
    """Run one media command and capture its text output.

    Args:
        command: The program and its arguments, never a shell string.

    Returns:
        The completed process.

    Raises:
        QaToolError: If the program is not installed.
    """
    try:
        return subprocess.run(command, capture_output=True, text=True, check=False)  # noqa: S603
    except FileNotFoundError as error:
        message = f"{command[0]} is not installed or not on PATH; install FFmpeg to run export QA"
        raise QaToolError(message) from error


def _probe(path: Path, runner: CommandRunner) -> dict[str, object]:
    """Read the container and stream metadata with FFprobe.

    Args:
        path: The video file.
        runner: Runs FFprobe.

    Returns:
        The decoded FFprobe JSON object.

    Raises:
        QaToolError: If the file is missing, FFprobe fails or the
            JSON is not an object.
    """
    if not path.is_file():
        message = f"video file not found: {path}"
        raise QaToolError(message)
    result = runner(
        [
            "ffprobe",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ]
    )
    if result.returncode != 0:
        detail = result.stderr.strip() or f"exit {result.returncode}"
        message = f"ffprobe failed for {path}: {detail}"
        raise QaToolError(message)
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        message = f"ffprobe printed invalid JSON for {path}: {error}"
        raise QaToolError(message) from error
    if not isinstance(payload, dict):
        message = f"ffprobe printed an unexpected value for {path}"
        raise QaToolError(message)
    return payload


def _int_value(value: object) -> int:
    """Read one ffprobe integer field, defaulting malformed values to 0.

    Args:
        value: The raw JSON value from a probe stream.

    Returns:
        The integer value, or 0 when the field is missing or malformed.
    """
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            return 0
    return 0


def _streams_of(payload: dict[str, object], codec_type: str) -> list[dict[str, object]]:
    """Return the streams of one media type, in file order.

    Args:
        payload: The decoded FFprobe JSON.
        codec_type: The FFprobe codec type, such as video or audio.

    Returns:
        The matching streams.
    """
    streams = payload.get("streams")
    if not isinstance(streams, list):
        return []
    return [
        stream
        for stream in streams
        if isinstance(stream, dict) and stream.get("codec_type") == codec_type
    ]


def _rotation(stream: dict[str, object]) -> float:
    """Return the display rotation of a video stream in degrees.

    Args:
        stream: One FFprobe video stream.

    Returns:
        The rotation normalized to 0 to 360, or 0 when it is not tagged.
    """
    side_data = stream.get("side_data_list")
    if isinstance(side_data, list):
        for entry in side_data:
            if isinstance(entry, dict) and "rotation" in entry:
                try:
                    return float(entry["rotation"]) % 360.0
                except (TypeError, ValueError):
                    break
    tags = stream.get("tags")
    if isinstance(tags, dict) and "rotate" in tags:
        try:
            return float(tags["rotate"]) % 360.0
        except (TypeError, ValueError):
            pass
    return 0.0


def _display_dimensions(width: int, height: int, rotation: float) -> tuple[int, int]:
    """Return the width and height a viewer sees after display rotation.

    Args:
        width: Coded width in pixels.
        height: Coded height in pixels.
        rotation: Display rotation in degrees.

    Returns:
        The displayed dimensions.
    """
    if round(rotation) % 180 == QUARTER_TURN_DEGREES:
        return height, width
    return width, height


def _frame_rate(stream: dict[str, object]) -> float | None:
    """Read the average or nominal frame rate of a video stream.

    Args:
        stream: One FFprobe video stream.

    Returns:
        The frame rate, or None when neither field holds a usable ratio.
    """
    for key in ("avg_frame_rate", "r_frame_rate"):
        raw = stream.get(key)
        if not isinstance(raw, str) or "/" not in raw:
            continue
        numerator_text, denominator_text = raw.split("/", 1)
        try:
            numerator = float(numerator_text)
            denominator = float(denominator_text)
        except ValueError:
            continue
        if denominator > 0 and numerator > 0:
            return numerator / denominator
    return None


def _color_check(name: str, actual: object, expected: str) -> Check:
    """Build one color tag check.

    Args:
        name: The tag name, such as color_primaries.
        actual: The value read from FFprobe.
        expected: The expected tag value.

    Returns:
        The check result.
    """
    value = str(actual) if actual not in (None, "") else "unknown"
    return Check(name, value == expected, f"{value} (expected {expected})")


def _parse_intervals(text: str, pattern: re.Pattern[str]) -> list[tuple[float, float]]:
    """Parse start and end pairs from FFmpeg filter output.

    Args:
        text: The FFmpeg standard error text.
        pattern: The pattern with the start and end time groups.

    Returns:
        The intervals in seconds, in the order FFmpeg printed them.
    """
    return [(float(match.group(1)), float(match.group(2))) for match in pattern.finditer(text)]


def _interval_touches(intervals: list[tuple[float, float]], start: float, end: float) -> bool:
    """Return whether any interval overlaps a time window.

    Args:
        intervals: The measured intervals.
        start: The window start in seconds.
        end: The window end in seconds.

    Returns:
        True when an interval overlaps the window.
    """
    return any(
        interval_start < end and interval_end > start for interval_start, interval_end in intervals
    )


def _detect_head_tail_issues(
    path: Path, duration: float, head_tail_seconds: float, runner: CommandRunner
) -> tuple[list[str], list[str]]:
    """Find black and frozen intervals at the head and tail of the file.

    Args:
        path: The video file.
        duration: The container duration in seconds.
        head_tail_seconds: Seconds checked at each end.
        runner: Runs FFmpeg.

    Returns:
        The black findings and the freeze findings, each readable.

    Raises:
        QaToolError: If FFmpeg fails.
    """
    if head_tail_seconds <= 0 or duration <= 0:
        return [], []
    filter_chain = (
        f"blackdetect=d={BLACK_MINIMUM_SECONDS}:pix_th={BLACK_PIXEL_THRESHOLD},"
        f"freezedetect=n={FREEZE_NOISE_THRESHOLD}:d={FREEZE_MINIMUM_SECONDS}"
    )
    result = runner(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-v",
            "info",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-i",
            str(path),
            "-vf",
            filter_chain,
            "-an",
            "-f",
            "null",
            "-",
        ]
    )
    if result.returncode != 0:
        detail = result.stderr.strip() or f"exit {result.returncode}"
        message = f"ffmpeg frame scan failed for {path}: {detail}"
        raise QaToolError(message)

    head_end = min(duration, head_tail_seconds)
    tail_start = max(0.0, duration - head_tail_seconds)
    black_intervals = _parse_intervals(result.stderr, BLACK_INTERVAL_RE)
    freeze_intervals = _parse_intervals(result.stderr, FREEZE_INTERVAL_RE)

    black_findings: list[str] = []
    if _interval_touches(black_intervals, 0.0, head_end):
        black_findings.append(f"black frames in the first {head_end:.2f}s")
    if _interval_touches(black_intervals, tail_start, duration):
        black_findings.append(f"black frames in the last {duration - tail_start:.2f}s")

    freeze_findings: list[str] = []
    if _interval_touches(freeze_intervals, 0.0, head_end):
        freeze_findings.append(f"frozen frames in the first {head_end:.2f}s")
    if _interval_touches(freeze_intervals, tail_start, duration):
        freeze_findings.append(f"frozen frames in the last {duration - tail_start:.2f}s")
    return black_findings, freeze_findings


def _measure_loudness(path: Path, runner: CommandRunner) -> tuple[float | None, float | None]:
    """Measure integrated loudness and true peak with the ebur128 filter.

    Args:
        path: The video file.
        runner: Runs FFmpeg.

    Returns:
        The integrated loudness in LUFS and the true peak in dBTP. A
        value is None when FFmpeg printed no number for it.

    Raises:
        QaToolError: If FFmpeg fails.
    """
    result = runner(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-v",
            "info",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-i",
            str(path),
            "-map",
            "0:a:0",
            "-af",
            "ebur128=peak=true",
            "-f",
            "null",
            "-",
        ]
    )
    if result.returncode != 0:
        detail = result.stderr.strip() or f"exit {result.returncode}"
        message = f"ffmpeg loudness scan failed for {path}: {detail}"
        raise QaToolError(message)
    loudness_match = INTEGRATED_LOUDNESS_RE.search(result.stderr)
    peak_match = TRUE_PEAK_RE.search(result.stderr)
    loudness = float(loudness_match.group(1)) if loudness_match else None
    true_peak = float(peak_match.group(1)) if peak_match else None
    return loudness, true_peak


def _duration(payload: dict[str, object]) -> float:
    """Read the container duration in seconds.

    Args:
        payload: The decoded FFprobe JSON.

    Returns:
        The duration, or 0 when it is missing or not a number.
    """
    container = payload.get("format")
    if not isinstance(container, dict):
        return 0.0
    raw = container.get("duration")
    try:
        return max(0.0, float(raw)) if raw is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def run_export_checks(
    path: Path, target: ExportTarget, runner: CommandRunner | None = None
) -> list[Check]:
    """Run every export QA check against one file.

    Args:
        path: The rendered video file.
        target: The delivery profile.
        runner: Runs FFprobe and FFmpeg. Defaults to the real
            subprocess runner. Tests pass a fake so no program starts.

    Returns:
        Every check, in reading order.

    Raises:
        QaToolError: If the file or a required program is missing, or
            a media command fails.
    """
    run = _run_command if runner is None else runner
    resolved = path.resolve()
    payload = _probe(resolved, run)
    checks: list[Check] = []
    duration = _duration(payload)

    video_streams = _streams_of(payload, "video")
    audio_streams = _streams_of(payload, "audio")
    container = payload.get("format")
    container_name = str(container.get("format_name")) if isinstance(container, dict) else "unknown"
    checks.append(
        Check(
            "container",
            bool(container) and duration > 0,
            f"{container_name}, duration {duration:.3f}s",
        )
    )
    checks.append(
        Check("video_stream", bool(video_streams), f"{len(video_streams)} video stream(s)")
    )

    if video_streams:
        stream = video_streams[0]
        width = _int_value(stream.get("width"))
        height = _int_value(stream.get("height"))
        rotation = _rotation(stream)
        display_width, display_height = _display_dimensions(width, height, rotation)

        codec = str(stream.get("codec_name") or "unknown")
        checks.append(
            Check(
                "video_codec",
                codec == target.video_codec,
                f"{codec} (expected {target.video_codec})",
            )
        )
        resolution_ok = (display_width, display_height) == (target.width, target.height)
        checks.append(
            Check(
                "resolution",
                resolution_ok,
                f"displayed {display_width}x{display_height} (coded {width}x{height}, "
                f"rotation {rotation:g}) expected {target.width}x{target.height}",
            )
        )

        frame_rate = _frame_rate(stream)
        checks.append(
            Check(
                "fps",
                frame_rate is not None and abs(frame_rate - target.fps) <= FPS_TOLERANCE,
                f"{frame_rate if frame_rate is not None else 'unknown'} fps "
                f"(expected {target.fps:g})",
            )
        )

        pixel_format = str(stream.get("pix_fmt") or "unknown")
        checks.append(
            Check(
                "pixel_format",
                pixel_format == target.pixel_format,
                f"{pixel_format} (expected {target.pixel_format})",
            )
        )

        checks.extend(
            [
                _color_check("color_primaries", stream.get("color_primaries"), "bt709"),
                _color_check("color_transfer", stream.get("color_transfer"), "bt709"),
                _color_check("color_space", stream.get("color_space"), "bt709"),
                _color_check("color_range", stream.get("color_range"), "tv"),
            ]
        )

        black_findings, freeze_findings = _detect_head_tail_issues(
            resolved, duration, target.head_tail_seconds, run
        )
        checks.append(
            Check(
                "head_tail_black",
                not black_findings,
                ", ".join(black_findings) or "clean head and tail",
            )
        )
        checks.append(
            Check(
                "head_tail_freeze",
                not freeze_findings,
                ", ".join(freeze_findings) or "no frozen head or tail",
            )
        )

    if not audio_streams:
        checks.append(Check("audio_stream", ok=False, detail="no audio stream"))
    else:
        audio = audio_streams[0]
        codec = str(audio.get("codec_name") or "unknown")
        checks.append(
            Check(
                "audio_codec",
                codec == target.audio_codec,
                f"{codec} (expected {target.audio_codec})",
            )
        )
        sample_rate = _int_value(audio.get("sample_rate"))
        checks.append(
            Check(
                "audio_sample_rate",
                sample_rate == target.sample_rate,
                f"{sample_rate} Hz (expected {target.sample_rate} Hz)",
            )
        )
        channels = _int_value(audio.get("channels"))
        checks.append(
            Check(
                "audio_channels",
                channels == target.channels,
                f"{channels} channel(s) (expected {target.channels})",
            )
        )

        loudness, true_peak = _measure_loudness(resolved, run)
        loudness_ok = (
            loudness is not None and abs(loudness - target.loudness) <= target.loudness_tolerance
        )
        checks.append(
            Check(
                "loudness",
                loudness_ok,
                f"{loudness if loudness is not None else 'unknown'} LUFS "
                f"(expected {target.loudness:g} +/- {target.loudness_tolerance:g})",
            )
        )
        peak_ok = true_peak is not None and true_peak <= target.true_peak_max
        checks.append(
            Check(
                "true_peak",
                peak_ok,
                f"{true_peak if true_peak is not None else 'unknown'} dBTP "
                f"(maximum {target.true_peak_max:g})",
            )
        )

    return checks
