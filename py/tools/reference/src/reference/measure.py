"""Measure reference timing, motion energy, audio onsets and label alignment.

Port of Studio ``measure_reference.py``. This module stays over the
~300-line guideline on purpose: probing, frame mapping, cut detection,
motion, onsets, label matching and previews are one coherent pipeline
over a single decoded-frame table, and splitting them would pass that
table between files for no reader benefit.
"""

from __future__ import annotations

import json
import math
import re
import subprocess
from bisect import bisect_left
from dataclasses import asdict, dataclass
from fractions import Fraction
from pathlib import Path
from typing import Final

LOCAL_PROTOCOLS: Final = "file,pipe"
FRAME_HEADER_RE: Final = re.compile(r"pts_time:([0-9]+(?:\.[0-9]+)?)")
SHOWINFO_PTS_RE: Final = re.compile(r"pts_time:\s*([0-9]+(?:\.[0-9]+)?)")
SIGNALSTATS_YAVG_RE: Final = re.compile(r"lavfi\.signalstats\.YAVG=([0-9]+(?:\.[0-9]+)?)")
ASTATS_RMS_RE: Final = re.compile(r"lavfi\.astats\.Overall\.RMS_level=([^\s]+)")
ONSET_COOLDOWN_SECONDS: Final = 0.1
"""Cooldown between audio onsets, so one loud frame cannot fire twice."""

LABEL_KINDS: Final[frozenset[str]] = frozenset({"any", "cut", "visual", "audio"})
"""Label kinds :func:`match_labels` knows how to match."""


class ReferenceMeasureError(ValueError):
    """A video, label file or ffmpeg run that cannot be measured."""


@dataclass(frozen=True)
class VideoInfo:
    """Basic video stream metadata required for frame-accurate timing.

    Attributes:
        width: Video width in pixels.
        height: Video height in pixels.
        fps: Average frame rate as a fraction.
        duration: Container or stream duration in seconds.
        has_audio: Whether any audio stream exists.
    """

    width: int
    height: int
    fps: Fraction
    duration: float
    has_audio: bool


@dataclass(frozen=True)
class ShotCut:
    """Detected scene cut timestamp and zero-based frame index.

    Attributes:
        frame: Zero-based decoded frame index of the cut.
        time: Presentation time in seconds.
    """

    frame: int
    time: float


@dataclass(frozen=True)
class MotionSample:
    """Per-frame mean luma difference inside the analyzed region.

    Attributes:
        frame: Zero-based decoded frame index.
        time: Presentation time in seconds.
        energy: Mean absolute luma difference for the frame.
    """

    frame: int
    time: float
    energy: float


@dataclass(frozen=True)
class AudioOnset:
    """Detected audio onset timestamp, frame index and RMS level.

    Attributes:
        frame: Zero-based decoded frame index.
        time: Presentation time in seconds.
        rms_db: RMS level in dBFS at the onset frame.
    """

    frame: int
    time: float
    rms_db: float


@dataclass(frozen=True)
class LabelComparison:
    """Comparison between a manual timing label and observed onsets.

    Attributes:
        label: Manual label text.
        expected_time: Expected time in seconds.
        expected_frame: Expected frame index.
        status: ``matched`` or ``inconclusive``.
        observed_time: Matched onset time, or None.
        observed_frame: Matched onset frame, or None.
        error_frames: Observed minus expected frame, or None.
        note: Why the label matched or stayed inconclusive.
    """

    label: str
    expected_time: float
    expected_frame: int
    status: str
    observed_time: float | None
    observed_frame: int | None
    error_frames: int | None
    note: str


def _run_media(args: list[str], path: Path, *, capture_stderr: bool = False) -> str:
    """Run an ffmpeg or ffprobe command.

    Args:
        args: The command and its arguments.
        path: Media path named in a failure message.
        capture_stderr: Return stderr instead of stdout (showinfo prints there).

    Returns:
        The captured output text.

    Raises:
        ReferenceMeasureError: When the command exits nonzero.
    """
    result = subprocess.run(args, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        detail = result.stderr.strip() or f"exit {result.returncode}"
        raise ReferenceMeasureError(f"{args[0]} failed for {path}: {detail}")
    return result.stderr if capture_stderr else result.stdout


def probe_video(path: Path) -> VideoInfo:
    """Read video dimensions, frame rate, duration and audio presence.

    Args:
        path: Local video file to probe.

    Returns:
        The probed video metadata.

    Raises:
        ReferenceMeasureError: When the file, stream or frame rate is unusable.
    """
    if not path.is_file():
        raise ReferenceMeasureError(f"video file not found: {path}")

    output = _run_media(
        [
            "ffprobe",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-show_entries",
            "format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate,duration",
            "-of",
            "json",
            str(path),
        ],
        path,
    )
    payload = json.loads(output)
    streams = payload.get("streams") if isinstance(payload, dict) else None
    if not isinstance(streams, list):
        raise ReferenceMeasureError(f"unexpected ffprobe JSON for {path}")

    video_stream = next(
        (s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"), None
    )
    if video_stream is None:
        raise ReferenceMeasureError(f"no video stream in {path}")

    has_audio = any(isinstance(s, dict) and s.get("codec_type") == "audio" for s in streams)
    rate_str = video_stream.get("avg_frame_rate") or video_stream.get("r_frame_rate") or "0/1"
    if rate_str == "0/0":
        rate_str = video_stream.get("r_frame_rate") or "0/1"
    fps = Fraction(str(rate_str))
    if fps <= 0:
        raise ReferenceMeasureError(f"invalid frame rate {rate_str!r} in {path}")

    container = payload.get("format") if isinstance(payload.get("format"), dict) else {}
    raw_duration = video_stream.get("duration") or container.get("duration") or "0"
    duration = float(raw_duration) if raw_duration != "N/A" else 0.0
    return VideoInfo(
        width=int(video_stream["width"]),
        height=int(video_stream["height"]),
        fps=fps,
        duration=duration,
        has_audio=has_audio,
    )


def validate_crop(crop: tuple[int, int, int, int] | None, info: VideoInfo) -> str | None:
    """Validate crop bounds against video dimensions.

    Args:
        crop: ``(x, y, width, height)`` or None for the full frame.
        info: Probed video metadata.

    Returns:
        The ffmpeg crop filter, or None for the full frame.

    Raises:
        ReferenceMeasureError: When the crop falls outside the frame.
    """
    if crop is None:
        return None
    x, y, width, height = crop
    outside = (
        x < 0
        or y < 0
        or width < 1
        or height < 1
        or x + width > info.width
        or y + height > info.height
    )
    if outside:
        raise ReferenceMeasureError(f"crop {list(crop)} must fit inside {info.width}x{info.height}")
    return f"crop={width}:{height}:{x}:{y}"


def probe_frame_pts(path: Path) -> list[float]:
    """Read the ordered presentation timestamps of every decoded video frame.

    Args:
        path: Local video file to probe.

    Returns:
        One presentation time in seconds per decoded frame, in decode order.

    Raises:
        ReferenceMeasureError: When any frame has no usable timestamp.
    """
    output = _run_media(
        [
            "ffprobe",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-select_streams",
            "V:0",
            "-show_frames",
            "-show_entries",
            "frame=pts_time,best_effort_timestamp_time",
            "-of",
            "json",
            str(path),
        ],
        path,
    )
    payload = json.loads(output)
    frames = payload.get("frames") if isinstance(payload, dict) else None
    if not isinstance(frames, list) or not frames:
        raise ReferenceMeasureError(f"no decoded video frames in {path}")

    pts_table: list[float] = []
    for index, frame in enumerate(frames):
        if not isinstance(frame, dict):
            raise ReferenceMeasureError(f"invalid frame metadata at index {index} in {path}")
        raw_pts = frame.get("pts_time")
        if raw_pts in (None, "N/A"):
            raw_pts = frame.get("best_effort_timestamp_time")
        if raw_pts in (None, "N/A"):
            raise ReferenceMeasureError(f"missing pts_time at decoded frame {index} in {path}")
        pts_table.append(float(raw_pts))
    return pts_table


def time_to_frame(time_s: float, frame_pts: list[float]) -> int:
    """Map a timestamp in seconds to the nearest zero-based decoded frame index.

    Args:
        time_s: Presentation time in seconds.
        frame_pts: Ordered per-frame presentation times.

    Returns:
        The nearest decoded frame index.

    Raises:
        ReferenceMeasureError: When the frame table is empty.
    """
    if not frame_pts:
        raise ReferenceMeasureError("frame PTS table is empty")
    if all(frame_pts[index] <= frame_pts[index + 1] for index in range(len(frame_pts) - 1)):
        idx = bisect_left(frame_pts, time_s)
        if idx == 0:
            return 0
        if idx == len(frame_pts):
            return len(frame_pts) - 1
        if frame_pts[idx] - time_s < time_s - frame_pts[idx - 1]:
            return idx
        return idx - 1
    return min(range(len(frame_pts)), key=lambda index: abs(frame_pts[index] - time_s))


def detect_cuts(path: Path, threshold: float, frame_pts: list[float]) -> list[ShotCut]:
    """Detect shot cuts using ffmpeg scene-change scoring and showinfo timestamps.

    Args:
        path: Local video file to analyze.
        threshold: ffmpeg scene-change threshold.
        frame_pts: Ordered per-frame presentation times.

    Returns:
        One cut per detected scene change, in time order.
    """
    stderr = _run_media(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "info",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-threads",
            "2",
            "-i",
            str(path),
            "-vf",
            f"select='gt(scene,{threshold})',showinfo",
            "-an",
            "-f",
            "null",
            "-",
        ],
        path,
        capture_stderr=True,
    )
    cuts: list[ShotCut] = []
    for line in stderr.splitlines():
        if "Parsed_showinfo" not in line:
            continue
        match = SHOWINFO_PTS_RE.search(line)
        if match:
            pts_time = float(match.group(1))
            cuts.append(ShotCut(frame=time_to_frame(pts_time, frame_pts), time=round(pts_time, 6)))
    return cuts


def measure_motion_energy(
    path: Path, crop_filter: str | None, frame_pts: list[float]
) -> list[MotionSample]:
    """Compute per-frame mean luma difference inside the full frame or crop.

    Args:
        path: Local video file to analyze.
        crop_filter: Optional ffmpeg crop filter.
        frame_pts: Ordered per-frame presentation times.

    Returns:
        One motion sample per measured frame.
    """
    filters = [crop_filter] if crop_filter else []
    filters.extend(["tblend=all_mode=difference", "signalstats", "metadata=mode=print:file=-"])
    stdout = _run_media(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-threads",
            "2",
            "-i",
            str(path),
            "-vf",
            ",".join(filters),
            "-an",
            "-f",
            "null",
            "-",
        ],
        path,
    )
    samples: list[MotionSample] = []
    current_time: float | None = None
    for line in stdout.splitlines():
        header = FRAME_HEADER_RE.search(line)
        if header and line.startswith("frame:"):
            current_time = float(header.group(1))
            continue
        yavg = SIGNALSTATS_YAVG_RE.search(line)
        if yavg and current_time is not None:
            samples.append(
                MotionSample(
                    frame=time_to_frame(current_time, frame_pts),
                    time=round(current_time, 6),
                    energy=round(float(yavg.group(1)), 4),
                )
            )
            current_time = None
    return samples


def detect_audio_onsets(path: Path, onset_db: float, frame_pts: list[float]) -> list[AudioOnset]:
    """Detect audio onset times where frame RMS rises above the threshold.

    Args:
        path: Local video file to analyze.
        onset_db: RMS threshold in dBFS.
        frame_pts: Ordered per-frame presentation times.

    Returns:
        Onsets after the cooldown, in time order.
    """
    stdout = _run_media(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            LOCAL_PROTOCOLS,
            "-threads",
            "2",
            "-i",
            str(path),
            "-vn",
            "-af",
            "astats=metadata=1:reset=1,ametadata=mode=print:file=-",
            "-f",
            "null",
            "-",
        ],
        path,
    )
    onsets: list[AudioOnset] = []
    current_time: float | None = None
    was_active = False
    last_onset_time = -1.0

    for line in stdout.splitlines():
        header = FRAME_HEADER_RE.search(line)
        if header and line.startswith("frame:"):
            current_time = float(header.group(1))
            continue
        rms_match = ASTATS_RMS_RE.search(line)
        if rms_match and current_time is not None:
            raw_val = rms_match.group(1)
            rms_db = float("-inf") if raw_val == "-inf" else float(raw_val)
            is_active = rms_db >= onset_db
            cooled_down = current_time - last_onset_time >= ONSET_COOLDOWN_SECONDS
            if is_active and not was_active and cooled_down:
                onsets.append(
                    AudioOnset(
                        frame=time_to_frame(current_time, frame_pts),
                        time=round(current_time, 6),
                        rms_db=round(rms_db, 2),
                    )
                )
                last_onset_time = current_time
            was_active = is_active
            current_time = None
    return onsets


def _label_time(value: object, label: object) -> float:
    """Validate one label ``time`` value as a finite, non-bool number.

    Args:
        value: The raw ``time`` (or ``expected_time``) value from a label.
        label: The label text, named in a failure message.

    Returns:
        The time in seconds.

    Raises:
        ReferenceMeasureError: When the value is not a finite number, so
            a malformed label surfaces as CR-E2141, never a TypeError.
    """
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ReferenceMeasureError(f"label {label!r} time must be a number")
    result = float(value)
    if not math.isfinite(result):
        raise ReferenceMeasureError(f"label {label!r} time must be a finite number")
    return result


def load_labels(labels_path: Path, frame_pts: list[float]) -> list[dict[str, object]]:
    """Load manual timing labels from a JSON list of objects.

    Args:
        labels_path: JSON file holding a list of label objects.
        frame_pts: Ordered per-frame presentation times.

    Returns:
        Parsed labels with expected time, frame and kind.

    Raises:
        ReferenceMeasureError: When a label is malformed or out of range.
    """
    if not labels_path.is_file():
        raise ReferenceMeasureError(f"labels file not found: {labels_path}")
    data = json.loads(labels_path.read_text(encoding="utf-8"))
    if not isinstance(data, list):
        raise ReferenceMeasureError(f"labels JSON in {labels_path} must be a list of objects")
    parsed: list[dict[str, object]] = []
    for index, item in enumerate(data):
        if not isinstance(item, dict) or "label" not in item:
            raise ReferenceMeasureError(f"label entry {index} must be an object with a 'label' key")
        if "time" in item:
            expected_time = _label_time(item["time"], item["label"])
            expected_frame = time_to_frame(expected_time, frame_pts)
        elif "expected_time" in item:
            expected_time = _label_time(item["expected_time"], item["label"])
            expected_frame = time_to_frame(expected_time, frame_pts)
        elif "frame" in item or "expected_frame" in item:
            raw_frame = item.get("frame", item.get("expected_frame"))
            if not isinstance(raw_frame, int) or isinstance(raw_frame, bool) or raw_frame < 0:
                raise ReferenceMeasureError(
                    f"label {item['label']!r} frame must be a non-negative integer"
                )
            if raw_frame >= len(frame_pts):
                raise ReferenceMeasureError(
                    f"label {item['label']!r} frame {raw_frame} exceeds decoded frame count "
                    f"{len(frame_pts)}"
                )
            expected_frame = raw_frame
            expected_time = frame_pts[raw_frame]
        else:
            raise ReferenceMeasureError(f"label {item['label']!r} must include 'time' or 'frame'")
        # An unknown kind would silently match nothing and read as
        # inconclusive, so refuse it here as a malformed label instead.
        raw_kind = item.get("kind", "any")
        if not isinstance(raw_kind, str) or raw_kind.strip().lower() not in LABEL_KINDS:
            raise ReferenceMeasureError(
                f"label {item['label']!r} kind must be one of any, cut, visual, audio"
            )
        parsed.append(
            {
                "label": str(item["label"]),
                "expected_time": expected_time,
                "expected_frame": expected_frame,
                "kind": raw_kind.strip().lower(),
            }
        )
    return parsed


def match_labels(
    labels: list[dict[str, object]],
    cuts: list[ShotCut],
    audio_onsets: list[AudioOnset],
    frame_pts: list[float],
    window: float,
) -> list[LabelComparison]:
    """Match each manual label to a single observed onset inside the window.

    Args:
        labels: Parsed labels from :func:`load_labels`.
        cuts: Detected shot cuts.
        audio_onsets: Detected audio onsets.
        frame_pts: Ordered per-frame presentation times.
        window: Tolerance in seconds around the expected time.

    Returns:
        One comparison per label; ambiguous windows stay inconclusive so a
        wide window can never silently claim the wrong onset.
    """
    comparisons: list[LabelComparison] = []
    for entry in labels:
        label = str(entry["label"])
        expected_time = float(entry["expected_time"])
        expected_frame = entry["expected_frame"]
        assert isinstance(expected_frame, int)
        kind = str(entry["kind"])

        candidates: list[float] = []
        if kind in ("any", "cut", "visual"):
            candidates.extend(c.time for c in cuts)
        if kind in ("any", "audio"):
            candidates.extend(a.time for a in audio_onsets)

        in_window = [t for t in candidates if abs(t - expected_time) <= window]
        if len(in_window) == 1:
            observed_time = in_window[0]
            observed_frame = time_to_frame(observed_time, frame_pts)
            comparisons.append(
                LabelComparison(
                    label=label,
                    expected_time=round(expected_time, 6),
                    expected_frame=expected_frame,
                    status="matched",
                    observed_time=round(observed_time, 6),
                    observed_frame=observed_frame,
                    error_frames=observed_frame - expected_frame,
                    note="single onset within window",
                )
            )
        else:
            reason = (
                "no onset within window"
                if not in_window
                else f"ambiguous: {len(in_window)} onsets within window"
            )
            comparisons.append(
                LabelComparison(
                    label=label,
                    expected_time=round(expected_time, 6),
                    expected_frame=expected_frame,
                    status="inconclusive",
                    observed_time=None,
                    observed_frame=None,
                    error_frames=None,
                    note=reason,
                )
            )
    return comparisons


def write_previews(
    path: Path, cuts: list[ShotCut], crop_filter: str | None, previews_dir: Path
) -> list[str]:
    """Extract one PNG still per detected cut by decoded frame index.

    Args:
        path: Local video file to extract from.
        cuts: Detected shot cuts.
        crop_filter: Optional ffmpeg crop filter.
        previews_dir: Folder the stills are written into.

    Returns:
        The preview file names, in cut order.
    """
    previews_dir.mkdir(parents=True, exist_ok=True)
    written: list[str] = []
    for cut in cuts:
        out_path = previews_dir / f"cut_f{cut.frame:05d}.png"
        filters = [f"select='eq(n,{cut.frame})'"]
        if crop_filter:
            filters.append(crop_filter)
        _run_media(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-protocol_whitelist",
                LOCAL_PROTOCOLS,
                "-threads",
                "2",
                "-i",
                str(path),
                "-vf",
                ",".join(filters),
                "-frames:v",
                "1",
                "-y",
                str(out_path),
            ],
            path,
        )
        written.append(out_path.name)
    return written


def format_markdown(report: dict[str, object]) -> str:
    """Format measurement results as a concise Markdown beat sheet.

    Args:
        report: The report dict :func:`measure_reference` returns.

    Returns:
        The beat-sheet Markdown text.
    """
    video = report["video"]
    assert isinstance(video, dict)
    cuts = report["cuts"]
    onsets = report["audioOnsets"]
    labels = report["labels"]
    assert isinstance(cuts, list) and isinstance(onsets, list) and isinstance(labels, list)
    lines = [
        "# Reference Beat Sheet",
        "",
        f"- File: `{report['file']}`",
        f"- Resolution: {video['width']}x{video['height']} @ {video['fps']} fps "
        f"({video['duration']:.3f}s)",
        f"- Cuts detected: {len(cuts)} | Audio onsets: {len(onsets)}",
        "",
        "## Shot cuts",
        "",
        "| Frame | Time (s) |",
        "|---|---|",
    ]
    for cut in cuts:
        lines.append(f"| {cut['frame']} | {cut['time']:.3f} |")
    if not cuts:
        lines.append("| (none) | - |")

    lines.extend(["", "## Audio onsets", "", "| Frame | Time (s) | RMS (dBFS) |", "|---|---|---|"])
    for onset in onsets:
        lines.append(f"| {onset['frame']} | {onset['time']:.3f} | {onset['rmsDb']:.1f} |")
    if not onsets:
        lines.append("| (none) | - | - |")

    if labels:
        lines.extend(
            [
                "",
                "## Label verification",
                "",
                "| Label | Expected (s / f) | Observed (s / f) | Error (frames) | Status | Note |",
                "|---|---|---|---|---|---|",
            ]
        )
        for item in labels:
            obs = (
                f"{item['observedTime']:.3f} / {item['observedFrame']}"
                if item["observedTime"] is not None
                else "-"
            )
            err = str(item["errorFrames"]) if item["errorFrames"] is not None else "-"
            lines.append(
                f"| {item['label']} | {item['expectedTime']:.3f} / {item['expectedFrame']} "
                f"| {obs} | {err} | {item['status']} | {item['note']} |"
            )

    return "\n".join(lines) + "\n"


def measure_reference(
    path: Path,
    *,
    crop: tuple[int, int, int, int] | None = None,
    scene_threshold: float = 0.3,
    onset_db: float = -40.0,
    labels_path: Path | None = None,
    window_seconds: float = 0.06,
    previews_dir: Path | None = None,
) -> dict[str, object]:
    """Measure cuts, motion, audio onsets and optional label alignment.

    Args:
        path: Local video file to analyze.
        crop: Optional ``(x, y, width, height)`` motion region.
        scene_threshold: FFmpeg scene cut threshold (0..1).
        onset_db: Audio RMS onset threshold in dBFS.
        labels_path: Optional JSON list of manual labels.
        window_seconds: Label matching window in seconds.
        previews_dir: Optional folder for one still per cut.

    Returns:
        The camelCase report document the bridge writes as JSON.

    Raises:
        ReferenceMeasureError: When the file cannot be probed or measured.
    """
    video_path = path.resolve()
    info = probe_video(video_path)
    frame_pts = probe_frame_pts(video_path)
    crop_filter = validate_crop(crop, info)
    cuts = detect_cuts(video_path, scene_threshold, frame_pts)
    motion = measure_motion_energy(video_path, crop_filter, frame_pts)
    audio_onsets = detect_audio_onsets(video_path, onset_db, frame_pts) if info.has_audio else []
    labels_data = load_labels(labels_path.resolve(), frame_pts) if labels_path else []
    label_results = match_labels(labels_data, cuts, audio_onsets, frame_pts, window_seconds)
    previews = write_previews(video_path, cuts, crop_filter, previews_dir) if previews_dir else []
    return {
        "file": str(video_path),
        "video": {
            "width": info.width,
            "height": info.height,
            "fps": float(info.fps),
            "duration": info.duration,
            "hasAudio": info.has_audio,
        },
        "cuts": [_camel_cut(asdict(cut)) for cut in cuts],
        "motionEnergy": [_camel_motion(asdict(sample)) for sample in motion],
        "audioOnsets": [_camel_onset(asdict(onset)) for onset in audio_onsets],
        "labels": [_camel_label(asdict(item)) for item in label_results],
        "previews": previews,
    }


def _camel_cut(raw: dict[str, object]) -> dict[str, object]:
    """Return one cut in wire spelling (already camelCase single words)."""
    return {"frame": raw["frame"], "time": raw["time"]}


def _camel_motion(raw: dict[str, object]) -> dict[str, object]:
    """Return one motion sample in wire spelling."""
    return {"frame": raw["frame"], "time": raw["time"], "energy": raw["energy"]}


def _camel_onset(raw: dict[str, object]) -> dict[str, object]:
    """Return one audio onset in wire spelling."""
    return {"frame": raw["frame"], "time": raw["time"], "rmsDb": raw["rms_db"]}


def _camel_label(raw: dict[str, object]) -> dict[str, object]:
    """Return one label comparison in wire spelling."""
    return {
        "label": raw["label"],
        "expectedTime": raw["expected_time"],
        "expectedFrame": raw["expected_frame"],
        "status": raw["status"],
        "observedTime": raw["observed_time"],
        "observedFrame": raw["observed_frame"],
        "errorFrames": raw["error_frames"],
        "note": raw["note"],
    }
