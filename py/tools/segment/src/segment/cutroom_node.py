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

import fcntl
import shutil
import sys
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from segment.segment import (
    CHECKPOINT_PATH,
    CHECKPOINT_SHA256,
    SAM2_DIR,
    sha256_file,
    track_clip,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

__all__ = [
    "CHECKPOINT_PATH",
    "CPU_FALLBACK_CODE",
    "CPU_SECONDS_PER_FRAME",
    "EXPECTED_CHECKPOINT_SHA256",
    "MISSING_INPUT_CODE",
    "ML_MISSING_CODE",
    "SAM2_DIR",
    "TOOL_VERSION",
    "TRACK_MISSING_CODE",
    "BoxPrompt",
    "ClickPoint",
    "TrackRequest",
    "TrackResponse",
    "TrackRunReport",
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

GPU_LOCK_PATH: Final = Path.home() / ".cache" / "sina-tools" / "gpu.lock"
"""Shared GPU lock file (architecture.md section 9), taken by GPU runs."""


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
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    points: list[ClickPoint] = Field(default_factory=list)
    box: BoxPrompt | None = None
    frame: int = Field(default=0, ge=0)
    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")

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
        import torch  # type: ignore[import-not-found]
    except (ImportError, OSError, RuntimeError):
        return False
    return bool(torch.cuda.is_available())


@contextmanager
def gpu_lock(lock_path: Path | None = None) -> Iterator[None]:
    """Hold the shared GPU lock for one GPU run, blocking until it is free.

    Args:
        lock_path: Lock file to take. Defaults to the shared Studio lock
            at ``~/.cache/sina-tools/gpu.lock`` (architecture section 9).

    Yields:
        Nothing; the lock is held for the ``with`` body and released on
        exit, including on error.
    """
    path = GPU_LOCK_PATH if lock_path is None else lock_path
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = path.open("a+")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()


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


def _setup_error() -> Finding | None:
    """Check the SAM clone and checkpoint are present and hash-clean.

    Returns:
        The error finding naming the fix, or None when setup is ready.
    """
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
    if not CHECKPOINT_PATH.is_file():
        return _error_finding(
            TRACK_MISSING_CODE,
            f"The SAM 2.1 checkpoint is missing at {CHECKPOINT_PATH}.",
            hint,
        )
    if sha256_file(CHECKPOINT_PATH) != EXPECTED_CHECKPOINT_SHA256:
        return _error_finding(
            TRACK_MISSING_CODE,
            "The SAM 2.1 checkpoint fails its SHA-256 check.",
            hint,
        )
    return None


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
    setup_error = _setup_error()
    if setup_error is not None:
        return TrackResponse(outputs={}, findings=[setup_error])

    log_stderr("info", "Track operation running.", operation="track", device=device)
    tmp_path = Path(request.tmp_dir) / "mask.mp4"
    out_path = Path(request.out_dir) / "mask.mp4"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if device == "cuda":
            with gpu_lock():
                report = _run_track(
                    Path(video_path_value),
                    tmp_path,
                    points=params.points,
                    box=params.box,
                    frame=params.frame,
                    device=device,
                    checkpoint_path=CHECKPOINT_PATH,
                    sam2_dir=SAM2_DIR,
                )
        else:
            report = _run_track(
                Path(video_path_value),
                tmp_path,
                points=params.points,
                box=params.box,
                frame=params.frame,
                device=device,
                checkpoint_path=CHECKPOINT_PATH,
                sam2_dir=SAM2_DIR,
            )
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
    shutil.move(str(tmp_path), str(out_path))

    findings: list[Finding] = []
    if device == "cpu":
        estimated = report.frames * CPU_SECONDS_PER_FRAME
        findings.append(
            Finding(
                code=CPU_FALLBACK_CODE,
                severity=Severity.INFO,
                message=(
                    f"Tracking ran on the CPU rather than the GPU; "
                    f"the estimated time for {report.frames} frames is about "
                    f"{estimated:.0f} seconds."
                ),
                hint="Use device cuda on a machine with a GPU to track faster.",
                data={
                    "reason": "cpu-fallback",
                    "device": report.device,
                    "requestedDevice": params.device,
                    "frames": report.frames,
                    "estimatedSeconds": estimated,
                },
            )
        )
    return TrackResponse(outputs={"mask": str(out_path)}, findings=findings)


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
