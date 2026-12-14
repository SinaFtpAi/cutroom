"""The depth bridge tool: one ``depth`` operation (depth video).

Run as ``python -m depth.cutroom_node depth``, it reads one request on
stdin (architecture.md section 6), runs Video Depth Anything (Small,
Apache-2.0) from the pinned clone in ``~/.cache/cutroom/models/depth``
on the ``video`` input, moves the depth and decoded-source videos into
``out_dir``, and answers with the single JSON response. GPU runs hold
the shared GPU lock (``~/.cache/sina-tools/gpu.lock``, section 9); CPU
runs report an info finding with the estimated run time.

Importing this module loads no ML stack: the upstream run is a
subprocess started lazily by the depth runner (task P2.10 lead note).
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
from depth.dav2_onnx import DAV2_ONNX_PATH, normalise_depth, predict_depth
from depth.depth import (
    CHECKPOINT_PATH,
    CHECKPOINT_SHA256,
    VDA_DIR,
    DepthSetupError,
    extract_still,
    probe_fps,
    probe_frame_count,
    run_depth,
    sha256_file,
    trim_clip,
)

# Handler-side names for the ffmpeg boundary helpers, so tests can fake
# the trim and still-grab without touching the real ffmpeg helpers.
_trim_clip = trim_clip
_extract_still = extract_still

__all__ = [
    "BEAT_MAX_RES",
    "BEAT_WARNING_SECONDS",
    "CHECKPOINT_PATH",
    "CPU_FALLBACK_CODE",
    "CPU_SECONDS_PER_FRAME",
    "CPU_SECONDS_PER_STILL",
    "DAV2_ONNX_PATH",
    "EXPECTED_CHECKPOINT_SHA256",
    "GPU_LOCK_PATH",
    "LONG_BEAT_CODE",
    "MISSING_INPUT_CODE",
    "SETUP_MISSING_CODE",
    "TOOL_VERSION",
    "VDA_DIR",
    "CueRange",
    "DepthRequest",
    "DepthResponse",
    "DepthRunReport",
    "beat_cost_estimate",
    "depth_handler",
    "find_bench_dir",
    "gpu_lock",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Depth tool version reported in every bridge response."""

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a request without the declared ``video`` input."""

SETUP_MISSING_CODE: Final = "CR-E2111"
"""Finding code for a missing or corrupt upstream clone or checkpoint."""

GPU_UNAVAILABLE_CODE: Final = "CR-E2112"
"""Finding code for a ``cuda`` request refused on a machine with no GPU."""

CPU_FALLBACK_CODE: Final = "CR-I2110"
"""Info code for a CPU depth run, carrying the estimated run time."""

CPU_SECONDS_PER_FRAME: Final = 2.0
"""Planning estimate for one depth frame on the CPU, in seconds.

Not a measurement: the GPU loop ran about 65 ms per frame on the
RTX 4070 Ti Super (Studio depth test, 2026-11-22), and a CPU runs the
same vits network far slower. The finding says "estimated" so nobody
mistakes it for a promise.
"""

EXPECTED_CHECKPOINT_SHA256: Final = CHECKPOINT_SHA256
"""SHA-256 the downloaded Small checkpoint must match before it is used."""

LONG_BEAT_CODE: Final = "CR-W2110"
"""Warning code for a beat (cue range for depth) longer than 4 seconds.

Not yet in the TS findings registry: register CR-W2110 (warning,
\"Depth beat is longer than 4 seconds\") with the Lane A registry owner.
"""

BEAT_WARNING_SECONDS: Final = 4.0
"""Beat length in seconds above which a depth run earns a warning (task P8.10).

Longer beats cost linearly more CPU inference; the warning carries the
cost estimate so a spec author can split the beat or accept the time.
"""

BEAT_MAX_RES: Final = 720
"""Long-side cap, in pixels, for vda-small beat runs (task P8.10).

Beats are short parallax moments, so 720p depth is the CPU budget;
whole-clip runs keep the caller's ``maxRes``.
"""

CPU_SECONDS_PER_STILL: Final = 0.5
"""Planning estimate for one dav2-small-onnx still on the CPU, in seconds.

Not a measurement: one 518x518 ViT-Small ONNX pass is far cheaper than
a video frame sweep, and P8.12's bench replaces this estimate.
"""

CPU_SECONDS_PER_FRAME_BY_ENGINE: Final[dict[str, float]] = {
    "vda-small": CPU_SECONDS_PER_FRAME,
    "dav2-small-onnx": CPU_SECONDS_PER_STILL,
}
"""Planning CPU seconds per unit of work, by engine (per frame or per still)."""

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


class DepthRequest(BaseModel):
    """Params for the depth operation.

    Attributes:
        engine: ``vda-small`` (video beats, the default) or
            ``dav2-small-onnx`` (one still per beat). Defaults to
            ``vda-small``.
        device: ``auto``, ``cuda``, or ``cpu``. Defaults to ``auto``.
        allow_cpu_fallback: When a ``cuda`` request finds no GPU, run on
            the CPU instead of failing. Serialized on the wire as
            ``allowCpuFallback``. Defaults to True.
        max_res: Long side of the decoded frames in pixels, as upstream
            caps it. Serialized on the wire as ``maxRes``. Defaults to
            1280, the upstream default. Beat runs (cue ranges) are
            capped at 720 regardless (task P8.10).
        grayscale: Write the depth video in grayscale instead of the
            inferno colour map. Defaults to False.
        cue_ranges: Planned source-frame ranges to run depth on, from
            the P8.06 range planner. Empty runs the whole clip.
            Serialized on the wire as ``cueRanges``.
        fps: Clip frame rate, turning cue-range frames into seconds
            for the long-beat warning. Probed from the video when
            omitted. Serialized on the wire as ``fps``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    engine: Literal["vda-small", "dav2-small-onnx"] = Field(default="vda-small")
    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")
    max_res: int = Field(default=1280, gt=0, alias="maxRes")
    grayscale: bool = Field(default=False)
    cue_ranges: list[CueRange] = Field(default_factory=list, alias="cueRanges")
    fps: float | None = Field(default=None, gt=0)


class DepthResponse(BaseModel):
    """Result of the depth operation.

    Attributes:
        outputs: File paths under the keys ``depth`` (``<name>_vis.mp4``)
            and ``source`` (``<name>_src.mp4``) inside the request's
            ``out_dir``. Empty when the operation failed before the run.
        findings: Findings the operation produced, for example the info
            finding with the estimated time of a CPU run.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@dataclass(frozen=True)
class DepthRunReport:
    """What one depth run produced, as the handler needs it.

    Attributes:
        depth_path: The ``<name>_vis.mp4`` inside the tmp folder.
        source_path: The ``<name>_src.mp4`` inside the tmp folder.
        frames: Frame count of the clip.
    """

    depth_path: Path
    source_path: Path
    frames: int


def _gpu_available() -> bool:
    """Report whether torch sees a CUDA GPU, importing torch only here.

    Returns:
        True when at least one CUDA device is usable, False when torch is
        missing or no GPU answers. The upstream run also falls back to
        the CPU on its own, so a missing torch in this process (the
        subprocess carries the ML stack) reads as "no GPU here".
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
            depth codes; see the task report).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def _effective_device(params: DepthRequest) -> tuple[str, Finding | None]:
    """Resolve the requested device to ``cuda`` or ``cpu`` for this run.

    Args:
        params: Validated depth params.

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


def _setup_error() -> Finding | None:
    """Check the upstream clone and Small checkpoint are present and clean.

    Returns:
        The error finding naming the fix, or None when setup is ready.
    """
    hint = (
        "Run bash py/tools/depth/setup.sh to clone Video Depth Anything and "
        "download the Small checkpoint into ~/.cache/cutroom/models/depth."
    )
    if not (VDA_DIR / "run.py").is_file():
        return _error_finding(
            SETUP_MISSING_CODE,
            f"The Video Depth Anything clone is missing at {VDA_DIR}.",
            hint,
        )
    if not CHECKPOINT_PATH.is_file():
        return _error_finding(
            SETUP_MISSING_CODE,
            f"The Small depth checkpoint is missing at {CHECKPOINT_PATH}.",
            hint,
        )
    if sha256_file(CHECKPOINT_PATH) != EXPECTED_CHECKPOINT_SHA256:
        return _error_finding(
            SETUP_MISSING_CODE,
            "The Small depth checkpoint fails its SHA-256 check.",
            hint,
        )
    return None


def find_bench_dir() -> Path | None:
    """Find this host's bench folder, when one has been measured.

    The bench report (``bench/<host>.json``, task P8.02) may sit in
    the repo or under ``CUTROOM_BENCH_DIR``. The nearest ``bench``
    folder walking up from the working directory wins; no folder
    reads as "no bench yet" and estimates fall back to the labelled
    planning rates.

    Returns:
        The bench folder, or None when none is found.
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

    A bench entry that names this engine with both ``frames`` and
    ``wallTimeSeconds`` measured on a CPU gives a measured per-frame
    cost; anything else uses the engine's planning rate and says so,
    so nobody mistakes an estimate for a bench record.

    Args:
        frames: Frames (vda-small) or stills (dav2-small-onnx) to price.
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
                if entry.get("node") != "depth" or entry.get("engine") != engine:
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


def _dav2_setup_error() -> Finding | None:
    """Check the exported dav2-small ONNX file is present.

    Returns:
        The error finding naming the fix, or None when ready.
    """
    if not DAV2_ONNX_PATH.is_file():
        return _error_finding(
            SETUP_MISSING_CODE,
            f"The dav2-small ONNX model is missing at {DAV2_ONNX_PATH}.",
            "Run bash py/tools/depth/setup.sh to export the dav2-small ONNX "
            "model into ~/.cache/cutroom/models/depth.",
        )
    return None


def _long_beat_findings(
    params: DepthRequest, fps: float, bench_dir: Path | None
) -> list[Finding]:
    """Build one warning per cue range longer than the beat threshold.

    Args:
        params: Depth params carrying the cue ranges.
        fps: Clip frame rate, turning range frames into seconds.
        bench_dir: Bench folder for measured cost estimates, if any.

    Returns:
        One CR-W2110 warning per over-long range, in range order.
    """
    findings: list[Finding] = []
    for index, cue_range in enumerate(params.cue_ranges):
        range_frames = cue_range.end_frame - cue_range.start_frame
        range_seconds = range_frames / fps
        if range_seconds <= BEAT_WARNING_SECONDS:
            continue
        units = 1 if params.engine == "dav2-small-onnx" else range_frames
        estimated, source = beat_cost_estimate(units, params.engine, bench_dir)
        findings.append(
            Finding(
                code=LONG_BEAT_CODE,
                severity=Severity.WARNING,
                message=(
                    f"Depth beat {index} is {range_seconds:.1f} seconds long, "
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


def _run_dav2_still(still_path: Path, out_path: Path, onnx_path: Path) -> Path:
    """Run dav2-small-onnx on one grabbed still and write its depth PNG.

    Args:
        still_path: Grabbed RGB still inside the request tmp folder.
        out_path: Depth PNG path to write, inside the tmp folder.
        onnx_path: Exported dav2-small ONNX file.

    Returns:
        The depth PNG path it wrote.
    """
    import numpy as np
    from PIL import Image

    with Image.open(still_path) as grabbed:
        rgb = grabbed.convert("RGB")
        image = np.asarray(rgb)
    depth = predict_depth(image, onnx_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(normalise_depth(depth), mode="L").save(str(out_path))
    return out_path


def _resolve_fps(params: DepthRequest, video_path: Path) -> float:
    """Resolve the frame rate for beat timing (params first, then ffprobe).

    Args:
        params: Depth params, which may name the rate already.
        video_path: Input video to probe when the params do not.

    Returns:
        The frame rate in frames per second.
    """
    if params.fps is not None:
        return params.fps
    try:
        return probe_fps(video_path)
    except (OSError, RuntimeError, ValueError):
        return 30.0


def _run_depth(
    source: Path,
    output_dir: Path,
    *,
    max_res: int,
    grayscale: bool,
    device: str,
    vda_dir: Path,
    checkpoint_path: Path,
) -> DepthRunReport:
    """Run the upstream depth inference (the subprocess boundary).

    Args:
        source: Input video path.
        output_dir: Folder upstream writes its two videos into; the
            request tmp folder, so a killed run leaves nothing in out.
        max_res: Long side of the decoded frames in pixels.
        grayscale: Write the depth video in grayscale.
        device: ``cuda`` or ``cpu``.
        vda_dir: Pinned upstream clone folder.
        checkpoint_path: Small-model checkpoint (verified by the handler).

    Returns:
        The two output paths inside ``output_dir`` and the frame count.
    """
    report = run_depth(
        source,
        output_dir,
        max_res=max_res,
        grayscale=grayscale,
        device=device,
        vda_dir=vda_dir,
        checkpoint_path=checkpoint_path,
        log=lambda message: log_stderr("info", message, operation="depth"),
    )
    return DepthRunReport(
        depth_path=report.depth_path,
        source_path=report.source_path,
        frames=report.frames,
    )


def _run_vda_once(
    source: Path,
    run_dir: Path,
    *,
    max_res: int,
    grayscale: bool,
    device: str,
) -> DepthRunReport:
    """Run upstream vda-small once, holding the GPU lock on CUDA runs.

    Args:
        source: Clip or beat trim to run depth on.
        run_dir: Folder upstream writes its videos into.
        max_res: Long-side cap for this run.
        grayscale: Write the depth video in grayscale.
        device: Resolved device, ``cuda`` or ``cpu``.

    Returns:
        The depth report for this run.
    """
    if device == "cuda":
        with gpu_lock():
            return _run_depth(
                source,
                run_dir,
                max_res=max_res,
                grayscale=grayscale,
                device=device,
                vda_dir=VDA_DIR,
                checkpoint_path=CHECKPOINT_PATH,
            )
    return _run_depth(
        source,
        run_dir,
        max_res=max_res,
        grayscale=grayscale,
        device=device,
        vda_dir=VDA_DIR,
        checkpoint_path=CHECKPOINT_PATH,
    )


def _run_dav2_stills(
    params: DepthRequest,
    video_path: Path,
    tmp_dir: Path,
    out_dir: Path,
    device: str,
    bench_dir: Path | None,
) -> DepthResponse:
    """Run dav2-small-onnx on the midpoint still of every beat.

    Stills are the cheap CPU path for a graphic block: one frame per
    cue range (or the clip midpoint when no ranges are planned),
    inferred once and written as a greyscale PNG per beat.

    Args:
        params: Depth params: engine ``dav2-small-onnx`` plus ranges.
        video_path: Input video.
        tmp_dir: Request tmp folder for grabbed stills.
        out_dir: Request out folder for the finished depth PNGs.
        device: Resolved device, for the info finding.
        bench_dir: Bench folder for measured cost estimates, if any.

    Returns:
        A response with one ``still_<index>`` output per beat.
    """
    fps = _resolve_fps(params, video_path)
    findings: list[Finding] = _long_beat_findings(params, fps, bench_dir)
    if params.cue_ranges:
        still_frames = [
            cue_range.start_frame + (cue_range.end_frame - cue_range.start_frame) // 2
            for cue_range in params.cue_ranges
        ]
    else:
        still_frames = [probe_frame_count(video_path) // 2]
    outputs: dict[str, str] = {}
    for index, frame in enumerate(still_frames):
        still_path = _extract_still(video_path, frame, fps, tmp_dir / f"still_{index}.png")
        depth_path = _run_dav2_still(still_path, tmp_dir / f"depth_{index}.png", DAV2_ONNX_PATH)
        out_path = out_dir / depth_path.name
        shutil.move(str(depth_path), str(out_path))
        outputs[f"still_{index}"] = str(out_path)
    if device == "cpu":
        estimated, estimate_source = beat_cost_estimate(
            len(still_frames), "dav2-small-onnx", bench_dir
        )
        findings.append(
            Finding(
                code=CPU_FALLBACK_CODE,
                severity=Severity.INFO,
                message=(
                    f"Depth stills ran on the CPU; the estimated time for "
                    f"{len(still_frames)} still(s) is about {estimated:.0f} seconds."
                ),
                hint="Use device cuda on a machine with a GPU to run depth faster.",
                data={
                    "reason": "cpu-fallback",
                    "device": device,
                    "requestedDevice": params.device,
                    "engine": params.engine,
                    "stills": len(still_frames),
                    "estimatedSeconds": estimated,
                    "estimateSource": estimate_source,
                },
            )
        )
    return DepthResponse(outputs=outputs, findings=findings)


@node("depth", DepthRequest, DepthResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def depth_handler(params: DepthRequest, request: BridgeRequest) -> DepthResponse:
    """Run depth on the ``video`` input and move both videos to ``out_dir``.

    Upstream writes ``<name>_src.mp4`` and ``<name>_vis.mp4`` into the
    request tmp folder first; only the finished pair is moved into
    ``out_dir``, so a killed run never leaves a half-written video under
    its final name. GPU runs hold the shared GPU lock; CPU runs report
    an info finding with the estimated run time.

    Args:
        params: Validated depth params.
        request: The full bridge request, for the video input and the
            output folders.

    Returns:
        A response whose ``depth`` and ``source`` paths are the finished
        videos, or one error finding (and no outputs) for a missing
        input, a refused ``cuda`` request, or missing setup.

    Raises:
        DepthSetupError: When the clone vanishes between the setup check
            and the run (the dispatcher reports it as a tool failure).
        RuntimeError: When the upstream run itself fails.
    """
    video_path_value = request.inputs.get("video")
    if video_path_value is None:
        return DepthResponse(
            outputs={},
            findings=[
                _error_finding(
                    MISSING_INPUT_CODE,
                    "The depth operation has no video input.",
                    "Connect a video asset to the video input of the depth node.",
                )
            ],
        )
    device, device_error = _effective_device(params)
    if device_error is not None:
        return DepthResponse(outputs={}, findings=[device_error])
    setup_error = _dav2_setup_error() if params.engine == "dav2-small-onnx" else _setup_error()
    if setup_error is not None:
        return DepthResponse(outputs={}, findings=[setup_error])

    log_stderr("info", "Depth operation running.", operation="depth", device=device)
    tmp_dir = Path(request.tmp_dir)
    out_dir = Path(request.out_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    video_path = Path(video_path_value)
    bench_dir = find_bench_dir()
    findings: list[Finding] = []

    if params.engine == "dav2-small-onnx":
        return _run_dav2_stills(params, video_path, tmp_dir, out_dir, device, bench_dir)

    # vda-small: one upstream run per beat (or one whole-clip run).
    fps = _resolve_fps(params, video_path) if params.cue_ranges else 30.0
    findings.extend(_long_beat_findings(params, fps, bench_dir))
    ranges: list[CueRange | None] = list(params.cue_ranges) or [None]
    outputs: dict[str, str] = {}
    total_frames = 0
    try:
        for index, cue_range in enumerate(ranges):
            if cue_range is None:
                source = video_path
                run_dir = tmp_dir
                effective_max_res = params.max_res
            else:
                source = _trim_clip(
                    video_path,
                    tmp_dir / f"range_{index}.mp4",
                    start_frame=cue_range.start_frame,
                    frame_count=cue_range.end_frame - cue_range.start_frame,
                    fps=fps,
                )
                run_dir = tmp_dir / f"range_{index}_out"
                # Beats run at 720p: parallax moments do not need 1280p depth.
                effective_max_res = BEAT_MAX_RES
            run_dir.mkdir(parents=True, exist_ok=True)

            report = _run_vda_once(
                source,
                run_dir,
                max_res=effective_max_res,
                grayscale=params.grayscale,
                device=device,
            )
            total_frames += (
                cue_range.end_frame - cue_range.start_frame if cue_range else report.frames
            )
            shutil.move(str(report.depth_path), str(out_dir / report.depth_path.name))
            if report.source_path.is_file():
                shutil.move(str(report.source_path), str(out_dir / report.source_path.name))
            if cue_range is None:
                outputs["depth"] = str(out_dir / report.depth_path.name)
                outputs["source"] = str(out_dir / report.source_path.name)
            else:
                outputs[f"depth_{index}"] = str(out_dir / report.depth_path.name)
                outputs[f"source_{index}"] = str(out_dir / report.source_path.name)
    except DepthSetupError:
        # Re-check setup so the finding names what vanished, if it still has.
        vanished = _setup_error() or _error_finding(
            SETUP_MISSING_CODE,
            "The Video Depth Anything setup vanished during the run.",
            "Run bash py/tools/depth/setup.sh and run again.",
        )
        return DepthResponse(outputs={}, findings=[vanished])

    if device == "cpu":
        estimated, estimate_source = beat_cost_estimate(total_frames, "vda-small", bench_dir)
        findings.append(
            Finding(
                code=CPU_FALLBACK_CODE,
                severity=Severity.INFO,
                message=(
                    f"Depth ran on the CPU rather than the GPU; "
                    f"the estimated time for {total_frames} frames is about "
                    f"{estimated:.0f} seconds."
                ),
                hint="Use device cuda on a machine with a GPU to run depth faster.",
                data={
                    "reason": "cpu-fallback",
                    "device": device,
                    "requestedDevice": params.device,
                    "engine": params.engine,
                    "frames": total_frames,
                    "estimatedSeconds": estimated,
                    "estimateSource": estimate_source,
                },
            )
        )
    return DepthResponse(outputs=outputs, findings=findings)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m depth.cutroom_node <operation>``.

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
