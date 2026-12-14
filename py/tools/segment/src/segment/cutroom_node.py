"""The segment bridge tool: one ``track`` operation (SAM 2.1 mask video).

Run as ``python -m segment.cutroom_node track``, it reads one request on
stdin (architecture.md section 6), tracks the clicked object through the
``video`` input with SAM 2.1 from the pinned clone and checkpoint in
``~/.cache/cutroom/models/segment``, writes the mask video to ``tmp_dir``,
moves it into ``out_dir``, and answers with the single JSON response.
GPU runs hold the shared GPU lock (``~/.cache/sina-tools/gpu.lock``,
section 9); CPU runs report an info finding with the estimated time.

Importing this module loads no ML stack: torch and SAM are imported
lazily inside the tracking runner (task P2.10 lead note).
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import json
import os
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.gpu import GPU_LOCK_PATH, gpu_lock
from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from segment.segment import (
    CHECKPOINT_PATH,
    CHECKPOINT_SHA256,
    CONFIG,
    SAM2_DIR,
    TINY_CHECKPOINT_PATH,
    TINY_CHECKPOINT_SHA256,
    TINY_CONFIG,
    probe,
    sha256_file,
    track_clip,
    trim_clip,
)

# Handler-side name for the ffmpeg boundary helper, so tests can fake
# the trim without touching the real helper.
_trim_clip = trim_clip

__all__ = [
    "BEAT_WARNING_SECONDS",
    "CHECKPOINT_PATH",
    "CPU_FALLBACK_CODE",
    "CPU_SECONDS_PER_FRAME",
    "CPU_SECONDS_PER_FRAME_BY_ENGINE",
    "EXPECTED_CHECKPOINT_SHA256",
    "EXPECTED_TINY_CHECKPOINT_SHA256",
    "GPU_LOCK_PATH",
    "LONG_BEAT_CODE",
    "MISSING_INPUT_CODE",
    "ML_MISSING_CODE",
    "PROMPT_OUTSIDE_RANGES_CODE",
    "SAM2_DIR",
    "TINY_CHECKPOINT_PATH",
    "TOOL_VERSION",
    "TRACK_MISSING_CODE",
    "BoxPrompt",
    "ClickPoint",
    "CueRange",
    "TrackRequest",
    "TrackResponse",
    "TrackRunReport",
    "beat_cost_estimate",
    "find_bench_dir",
    "gpu_lock",
    "main",
    "track_handler",
]

TOOL_VERSION: Final = "0.1.0"
"""Segment tool version reported in every bridge response."""

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a request without the declared ``video`` input."""

TRACK_MISSING_CODE: Final = "CR-E2111"
"""Finding code for a missing or corrupt SAM clone or checkpoint."""

GPU_UNAVAILABLE_CODE: Final = "CR-E2112"
"""Finding code for a ``cuda`` request refused on a machine with no GPU."""

ML_MISSING_CODE: Final = "CR-E2113"
"""Finding code for a run without the optional ``ml`` ML stack installed."""

CPU_FALLBACK_CODE: Final = "CR-I2110"
"""Info code for a CPU tracking run, carrying the estimated run time."""

CPU_SECONDS_PER_FRAME: Final = 4.0
"""Planning estimate for one SAM 2.1 frame on the CPU, in seconds.

Not a measurement: the GPU rate was measured at 67.3 ms per frame on
the RTX 4070 Ti Super (Studio segment test, 2026-11-22), and a CPU runs
the same hiera-large propagation far slower. The finding says
"estimated" so nobody mistakes it for a promise.
"""

EXPECTED_CHECKPOINT_SHA256: Final = CHECKPOINT_SHA256
"""SHA-256 the downloaded checkpoint must match before it is loaded."""

EXPECTED_TINY_CHECKPOINT_SHA256: Final = TINY_CHECKPOINT_SHA256
"""SHA-256 the downloaded tiny checkpoint must match before it is loaded."""

LONG_BEAT_CODE: Final = "CR-W2111"
"""Warning code for a beat (cue range for tracking) longer than 4 seconds.

Not yet in the TS findings registry: register CR-W2111 (warning,
\"Segment beat is longer than 4 seconds\") with the Lane A registry owner.
"""

PROMPT_OUTSIDE_RANGES_CODE: Final = "CR-E2114"
"""Finding code for a prompt frame that sits in no planned cue range.

Not yet in the TS findings registry: register CR-E2114 (error,
\"Track prompt frame is outside every cue range\") with the registry owner.
"""

BEAT_WARNING_SECONDS: Final = 4.0
"""Beat length in seconds above which a tracking run earns a warning (task P8.10)."""

CPU_SECONDS_PER_FRAME_BY_ENGINE: Final[dict[str, float]] = {
    "sam21-tiny": 2.5,
    "sam2.1-large": CPU_SECONDS_PER_FRAME,
}
"""Planning CPU seconds per tracked frame, by engine (see CPU_SECONDS_PER_FRAME)."""

class ClickPoint(BaseModel):
    """One positive click point, in clip pixels.

    Attributes:
        x: Horizontal pixel coordinate.
        y: Vertical pixel coordinate.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    x: float = Field(ge=0)
    y: float = Field(ge=0)


class BoxPrompt(BaseModel):
    """One prompt box, top left then bottom right, in clip pixels.

    Attributes:
        x1: Left edge in pixels.
        y1: Top edge in pixels.
        x2: Right edge in pixels; must follow ``x1``.
        y2: Bottom edge in pixels; must follow ``y1``.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    x1: float = Field(ge=0)
    y1: float = Field(ge=0)
    x2: float = Field(ge=0)
    y2: float = Field(ge=0)

    @model_validator(mode="after")
    def check_corner_order(self) -> Self:
        """Require the bottom right corner to sit right of and below the top left.

        Returns:
            The validated box, unchanged.

        Raises:
            ValueError: When a corner pair is swapped or equal.
        """
        if self.x2 <= self.x1 or self.y2 <= self.y1:
            msg = "box bottom right corner must follow the top left corner"
            raise ValueError(msg)
        return self


class CueRange(BaseModel):
    """One planned cue range in source frames, end-exclusive (task P8.06 shape).

    Attributes:
        start_frame: First source frame of the range. Serialized on
            the wire as ``startFrame``.
        end_frame: First source frame after the range. Serialized on
            the wire as ``endFrame``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    start_frame: int = Field(ge=0, alias="startFrame")
    end_frame: int = Field(gt=0, alias="endFrame")

    @model_validator(mode="after")
    def check_end_after_start(self) -> Self:
        """Require the range to hold at least one frame.

        Returns:
            The validated range, unchanged.

        Raises:
            ValueError: When the end frame does not follow the start.
        """
        if self.end_frame <= self.start_frame:
            msg = "cue range endFrame must follow startFrame"
            raise ValueError(msg)
        return self


class TrackRequest(BaseModel):
    """Params for the track operation.

    Attributes:
        points: Positive click points in clip pixels. May be empty when
            a box is given.
        box: Optional prompt box in clip pixels.
        frame: Frame index holding the clicks or box. Defaults to 0.
        device: ``auto``, ``cuda``, or ``cpu``. Defaults to ``auto``.
        allow_cpu_fallback: When a ``cuda`` request finds no GPU, run on
            the CPU instead of failing. Serialized on the wire as
            ``allowCpuFallback``. Defaults to True.
        engine: ``sam21-tiny`` (the CPU engine, the default) or
            ``sam2.1-large`` (the quality engine). Defaults to
            ``sam21-tiny``.
        cue_ranges: Planned source-frame ranges to track, from the
            P8.06 range planner. Empty tracks the whole clip.
            Serialized on the wire as ``cueRanges``.
        fps: Clip frame rate, turning cue-range frames into seconds
            for the long-beat warning. Probed from the video when
            omitted.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    points: list[ClickPoint] = Field(default_factory=list)
    box: BoxPrompt | None = None
    frame: int = Field(default=0, ge=0)
    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")
    engine: Literal["sam21-tiny", "sam2.1-large"] = Field(default="sam21-tiny")
    cue_ranges: list[CueRange] = Field(default_factory=list, alias="cueRanges")
    fps: float | None = Field(default=None, gt=0)

    @model_validator(mode="after")
    def check_prompt_given(self) -> Self:
        """Require at least one click point or a box to track from.

        Returns:
            The validated request, unchanged.

        Raises:
            ValueError: When neither a point nor a box is given.
        """
        if not self.points and self.box is None:
            msg = "track needs at least one point or a box"
            raise ValueError(msg)
        return self


class TrackResponse(BaseModel):
    """Result of the track operation.

    Attributes:
        outputs: File path under the key ``mask``; the finished
            ``mask.mp4`` inside the request's ``out_dir``. Empty when
            the operation failed before tracking.
        findings: Findings the operation produced, for example the info
            finding with the estimated time of a CPU run.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@dataclass(frozen=True)
class TrackRunReport:
    """What one tracking run produced, as the handler needs it.

    Attributes:
        frames: Frames in the clip.
        seconds: Wall seconds of the propagation loop.
        device: Device the predictor actually ran on.
    """

    frames: int
    seconds: float
    device: str


def _gpu_available() -> bool:
    """Report whether torch sees a CUDA GPU, importing torch only here.

    Returns:
        True when at least one CUDA device is usable, False when torch is
        missing or no GPU answers.
    """
    try:
        import torch
    except (ImportError, OSError, RuntimeError):
        return False
    return bool(torch.cuda.is_available())


def _error_finding(code: str, message: str, hint: str) -> Finding:
    """Build one error finding for a request the handler refuses.

    Args:
        code: Registry code (``CR-E21xx`` until Lane A registers the
            segment codes; see the task report).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def _effective_device(params: TrackRequest) -> tuple[str, Finding | None]:
    """Resolve the requested device to ``cuda`` or ``cpu`` for this run.

    Args:
        params: Validated track params.

    Returns:
        The device to run on and, when a ``cuda`` request must stop
        because no GPU answers and the fallback is refused, the error
        finding (``None`` to continue).
    """
    if params.device == "cpu":
        return "cpu", None
    if _gpu_available():
        return "cuda", None
    if params.device == "cuda" and not params.allow_cpu_fallback:
        return "cuda", _error_finding(
            GPU_UNAVAILABLE_CODE,
            "CUDA was requested but no GPU is available on this machine.",
            "Run with device auto or cpu, or allow the CPU fallback.",
        )
    return "cpu", None


def _engine_details(engine: str) -> tuple[Path, str, str]:
    """Resolve one engine to its checkpoint path, pinned hash and config.

    Reads the module globals at call time so tests can point the
    handler at fake checkpoints the way they patch CHECKPOINT_PATH.

    Args:
        engine: Engine name from the request (``sam21-tiny`` default).

    Returns:
        The checkpoint path, expected SHA-256 and predictor config.
    """
    if engine == "sam21-tiny":
        return TINY_CHECKPOINT_PATH, EXPECTED_TINY_CHECKPOINT_SHA256, TINY_CONFIG
    return CHECKPOINT_PATH, EXPECTED_CHECKPOINT_SHA256, CONFIG


def _setup_error(engine: str = "sam21-tiny") -> Finding | None:
    """Check the SAM clone and the engine checkpoint are present and clean.

    Args:
        engine: Engine name whose checkpoint to verify.

    Returns:
        The error finding naming the fix, or None when setup is ready.
    """
    checkpoint_path, expected_sha256, _config = _engine_details(engine)
    hint = (
        "Run bash py/tools/segment/setup.sh to download the SAM 2 clone and "
        "checkpoint into ~/.cache/cutroom/models/segment."
    )
    if not SAM2_DIR.is_dir():
        return _error_finding(
            TRACK_MISSING_CODE,
            f"The SAM 2 clone is missing at {SAM2_DIR}.",
            hint,
        )
    if not checkpoint_path.is_file():
        return _error_finding(
            TRACK_MISSING_CODE,
            f"The SAM 2.1 checkpoint is missing at {checkpoint_path}.",
            hint,
        )
    if sha256_file(checkpoint_path) != expected_sha256:
        return _error_finding(
            TRACK_MISSING_CODE,
            f"The SAM 2.1 checkpoint at {checkpoint_path} fails its SHA-256 check.",
            hint,
        )
    return None


def find_bench_dir() -> Path | None:
    """Find this host's bench folder, when one has been measured.

    Returns:
        The bench folder (``CUTROOM_BENCH_DIR`` or the nearest
        ``bench`` walking up from the working directory), or None.
    """
    override = os.environ.get("CUTROOM_BENCH_DIR", "")
    if override:
        candidate = Path(override)
        return candidate if candidate.is_dir() else None
    current = Path.cwd()
    for _ in range(5):
        bench = current / "bench"
        if bench.is_dir():
            return bench
        if current.parent == current:
            break
        current = current.parent
    return None


def beat_cost_estimate(
    frames: int, engine: str, bench_dir: Path | None
) -> tuple[float, str]:
    """Estimate one beat's CPU seconds from the bench, else the planning rate.

    Args:
        frames: Frames to price.
        engine: Engine name the estimate is for.
        bench_dir: Bench folder to read, or None for planning rates.

    Returns:
        The estimated seconds and their source: ``bench`` or
        ``planning-estimate``.
    """
    if bench_dir is not None:
        for report_path in sorted(bench_dir.glob("*.json")):
            try:
                report: object = json.loads(report_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(report, dict):
                continue
            entries = report.get("entries", [])
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                if entry.get("node") != "segment" or entry.get("engine") != engine:
                    continue
                bench_frames = entry.get("frames", entry.get("inputFrames"))
                wall = entry.get("wallTimeSeconds")
                if (
                    isinstance(bench_frames, (int, float))
                    and bench_frames > 0
                    and isinstance(wall, (int, float))
                ):
                    return frames * (float(wall) / float(bench_frames)), "bench"
    rate = CPU_SECONDS_PER_FRAME_BY_ENGINE.get(engine, CPU_SECONDS_PER_FRAME)
    return frames * rate, "planning-estimate"


def _long_beat_findings(
    params: TrackRequest, fps: float, bench_dir: Path | None
) -> list[Finding]:
    """Build one warning per cue range longer than the beat threshold.

    Args:
        params: Track params carrying the cue ranges.
        fps: Clip frame rate, turning range frames into seconds.
        bench_dir: Bench folder for measured cost estimates, if any.

    Returns:
        One CR-W2111 warning per over-long range, in range order.
    """
    findings: list[Finding] = []
    for index, cue_range in enumerate(params.cue_ranges):
        range_frames = cue_range.end_frame - cue_range.start_frame
        range_seconds = range_frames / fps
        if range_seconds <= BEAT_WARNING_SECONDS:
            continue
        estimated, source = beat_cost_estimate(range_frames, params.engine, bench_dir)
        findings.append(
            Finding(
                code=LONG_BEAT_CODE,
                severity=Severity.WARNING,
                message=(
                    f"Segment beat {index} is {range_seconds:.1f} seconds long, "
                    f"over the {BEAT_WARNING_SECONDS:.0f} second budget; "
                    f"the estimated CPU time is about {estimated:.0f} seconds."
                ),
                hint=(
                    "Split the beat into ranges under 4 seconds, or accept "
                    "the estimated time and run on the CPU."
                ),
                data={
                    "reason": "long-beat",
                    "engine": params.engine,
                    "rangeIndex": index,
                    "startFrame": cue_range.start_frame,
                    "endFrame": cue_range.end_frame,
                    "rangeFrames": range_frames,
                    "rangeSeconds": range_seconds,
                    "estimatedSeconds": estimated,
                    "estimateSource": source,
                },
            )
        )
    return findings


def _resolve_fps(params: TrackRequest, video_path: Path) -> float:
    """Resolve the frame rate for beat timing (params first, then ffprobe).

    Args:
        params: Track params, which may name the rate already.
        video_path: Input video to probe when the params do not.

    Returns:
        The frame rate in frames per second.
    """
    if params.fps is not None:
        return params.fps
    try:
        _width, _height, fps = probe(video_path)
        return float(fps)
    except (OSError, RuntimeError, ValueError):
        return 30.0


def _run_track(
    source: Path,
    output: Path,
    *,
    points: list[ClickPoint],
    box: BoxPrompt | None,
    frame: int,
    device: str,
    checkpoint_path: Path,
    sam2_dir: Path,
    config: str,
) -> TrackRunReport:
    """Run SAM 2.1 tracking over one clip (the lazy ML boundary).

    Args:
        source: Input video path.
        output: Mask video path, inside the request tmp folder.
        points: Positive click points in clip pixels.
        box: Optional prompt box.
        frame: Frame index holding the prompt.
        device: ``cuda`` or ``cpu``.
        checkpoint_path: SAM 2.1 checkpoint to load.
        sam2_dir: Pinned SAM 2 clone folder.
        config: SAM 2 predictor config for the chosen engine.

    Returns:
        The frames tracked, loop seconds, and device used.
    """
    import numpy as np

    box_array = (
        np.array([box.x1, box.y1, box.x2, box.y2], dtype=np.float32)
        if box is not None
        else None
    )
    report = track_clip(
        source,
        output,
        points=[(point.x, point.y) for point in points],
        box=box_array,
        frame=frame,
        device=device,
        checkpoint_path=checkpoint_path,
        sam2_dir=sam2_dir,
        config=config,
        log=lambda message: log_stderr("info", message, operation="track"),
    )
    return TrackRunReport(frames=report.frames, seconds=report.seconds, device=report.device)


@node("track", TrackRequest, TrackResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def track_handler(params: TrackRequest, request: BridgeRequest) -> TrackResponse:
    """Track the prompted object in the ``video`` input into ``out_dir/mask.mp4``.

    The mask is written to ``tmp_dir`` first and moved at the end, so a
    killed track never leaves a half-written file in ``out_dir``. GPU
    runs hold the shared GPU lock; CPU runs report an info finding with
    the estimated run time for the frame count.

    Args:
        params: Validated track params.
        request: The full bridge request, for the video input and the
            output folders.

    Returns:
        A response whose ``mask`` path is the finished mask video, or
        one error finding (and no outputs) for a missing input, a refused
        ``cuda`` request, missing setup, or a missing ML stack.
    """
    video_path_value = request.inputs.get("video")
    if video_path_value is None:
        return TrackResponse(
            outputs={},
            findings=[
                _error_finding(
                    MISSING_INPUT_CODE,
                    "The track operation has no video input.",
                    "Connect a video asset to the video input of the track node.",
                )
            ],
        )
    device, device_error = _effective_device(params)
    if device_error is not None:
        return TrackResponse(outputs={}, findings=[device_error])
    setup_error = _setup_error(params.engine)
    if setup_error is not None:
        return TrackResponse(outputs={}, findings=[setup_error])
    if params.cue_ranges and not any(
        cue_range.start_frame <= params.frame < cue_range.end_frame
        for cue_range in params.cue_ranges
    ):
        return TrackResponse(
            outputs={},
            findings=[
                _error_finding(
                    PROMPT_OUTSIDE_RANGES_CODE,
                    "The track prompt frame sits outside every cue range.",
                    "Move the prompt frame into one of the cue ranges, "
                    "or drop the cue ranges to track the whole clip.",
                )
            ],
        )

    log_stderr("info", "Track operation running.", operation="track", device=device)
    tmp_dir = Path(request.tmp_dir)
    out_dir = Path(request.out_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    video_path = Path(video_path_value)
    bench_dir = find_bench_dir()
    checkpoint_path, _expected_sha, config = _engine_details(params.engine)
    fps = _resolve_fps(params, video_path) if params.cue_ranges else 30.0
    findings: list[Finding] = _long_beat_findings(params, fps, bench_dir)
    ranges: list[CueRange | None] = list(params.cue_ranges) or [None]
    outputs: dict[str, str] = {}
    total_frames = 0
    report_device = device
    try:
        for index, cue_range in enumerate(ranges):
            if cue_range is None:
                source = video_path
                # Whole-clip runs keep the legacy mask.mp4 name and keys.
                stem = "mask"
                prompt_frame = params.frame
            else:
                source = _trim_clip(
                    video_path,
                    tmp_dir / f"range_{index}.mp4",
                    start_frame=cue_range.start_frame,
                    frame_count=cue_range.end_frame - cue_range.start_frame,
                    fps=fps,
                )
                stem = f"mask_{index}"
                # The prompt shifts into the trim; a range that does not
                # hold the prompt starts from its nearest edge frame.
                clamped = min(
                    max(params.frame, cue_range.start_frame), cue_range.end_frame - 1
                )
                prompt_frame = clamped - cue_range.start_frame
            tmp_path = tmp_dir / f"{stem}.mp4"
            out_path = out_dir / f"{stem}.mp4"
            if device == "cuda":
                with gpu_lock():
                    report = _run_track(
                        source,
                        tmp_path,
                        points=params.points,
                        box=params.box,
                        frame=prompt_frame,
                        device=device,
                        checkpoint_path=checkpoint_path,
                        sam2_dir=SAM2_DIR,
                        config=config,
                    )
            else:
                report = _run_track(
                    source,
                    tmp_path,
                    points=params.points,
                    box=params.box,
                    frame=prompt_frame,
                    device=device,
                    checkpoint_path=checkpoint_path,
                    sam2_dir=SAM2_DIR,
                    config=config,
                )
            report_device = report.device
            total_frames += (
                cue_range.end_frame - cue_range.start_frame if cue_range else report.frames
            )
            shutil.move(str(tmp_path), str(out_path))
            outputs[stem] = str(out_path)
    except ImportError:
        return TrackResponse(
            outputs={},
            findings=[
                _error_finding(
                    ML_MISSING_CODE,
                    "The SAM tracking ML stack (torch, SAM 2) is not installed.",
                    "Install the ml extra in py/tools/segment "
                    "(uv sync --extra ml) and run setup.sh, then run again.",
                )
            ],
        )

    if device == "cpu":
        estimated, estimate_source = beat_cost_estimate(
            total_frames, params.engine, bench_dir
        )
        findings.append(
            Finding(
                code=CPU_FALLBACK_CODE,
                severity=Severity.INFO,
                message=(
                    f"Tracking ran on the CPU rather than the GPU; "
                    f"the estimated time for {total_frames} frames is about "
                    f"{estimated:.0f} seconds."
                ),
                hint="Use device cuda on a machine with a GPU to track faster.",
                data={
                    "reason": "cpu-fallback",
                    "device": report_device,
                    "requestedDevice": params.device,
                    "engine": params.engine,
                    "frames": total_frames,
                    "estimatedSeconds": estimated,
                    "estimateSource": estimate_source,
                },
            )
        )
    return TrackResponse(outputs=outputs, findings=findings)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m segment.cutroom_node <operation>``.

    Args:
        argv: Arguments without the program name. Defaults to
            ``sys.argv[1:]``.

    Returns:
        The dispatch exit code (0, 1 or 2), or 2 when the invocation
        does not name exactly one operation.
    """
    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 1:
        log_stderr("error", "Expected exactly one operation argument.")
        return 2
    return int(run(arguments[0]))


if __name__ == "__main__":
    raise SystemExit(main())
