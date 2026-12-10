"""The mattehq bridge tool: one ``matte`` operation (BiRefNet alpha video).

Run as ``python -m mattehq.cutroom_node matte``, it reads one request on
stdin (architecture.md section 6), takes the shared GPU lock when the
matte runs on the GPU (``~/.cache/sina-tools/gpu.lock``, section 9),
downloads the BiRefNet weights on first use into
``~/.cache/cutroom/models/mattehq`` with a SHA-256 check, writes the
alpha video to ``tmp_dir``, moves it into ``out_dir``, and answers with
the single JSON response. When the matte runs on the CPU it reports an
info finding with the estimated run time.

Importing this module loads no ML stack: torch and transformers are
imported lazily inside the matte runner (task P2.10 lead note).
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import fcntl
import shutil
import sys
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Final, Literal

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from mattehq.mattehq import (
    DEFAULT_MODELS_DIR,
    MatteRunReport,
    MatteWeightsError,
    run_matte,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

__all__ = [
    "CPU_FALLBACK_CODE",
    "CPU_SECONDS_PER_FRAME",
    "GPU_LOCK_PATH",
    "MISSING_INPUT_CODE",
    "ML_MISSING_CODE",
    "TOOL_VERSION",
    "WEIGHTS_CODE",
    "MatteRequest",
    "MatteResponse",
    "gpu_lock",
    "main",
    "matte_handler",
]

TOOL_VERSION: Final = "0.1.0"
"""Mattehq tool version reported in every bridge response."""

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a request without the declared ``video`` input."""

WEIGHTS_CODE: Final = "CR-E2111"
"""Finding code for weights that fail their download or SHA-256 check."""

GPU_UNAVAILABLE_CODE: Final = "CR-E2112"
"""Finding code for a ``cuda`` request refused on a machine with no GPU."""

ML_MISSING_CODE: Final = "CR-E2113"
"""Finding code for a run without the optional ``ml`` ML stack installed."""

CPU_FALLBACK_CODE: Final = "CR-I2110"
"""Info code for a CPU matte run, carrying the estimated run time."""

CPU_SECONDS_PER_FRAME: Final = 2.5
"""Planning estimate for one BiRefNet frame on the CPU, in seconds.

Not a measurement: the GPU rate was measured at 122.9 ms per frame on
the RTX 4070 Ti Super (Studio mattehq test, 2026-11-22), and a CPU runs
the same 1024x1024 fp32 network roughly twenty times slower. The info
finding says "estimated" so nobody mistakes it for a promise.
"""

GPU_LOCK_PATH: Final = Path.home() / ".cache" / "sina-tools" / "gpu.lock"
"""Shared GPU lock file (architecture.md section 9), taken by GPU runs."""


class MatteRequest(BaseModel):
    """Params for the matte operation.

    Attributes:
        device: ``auto`` picks the GPU when one is available and falls
            back to the CPU, ``cuda`` requires a GPU, and ``cpu`` forces
            the CPU. Defaults to ``auto``.
        allow_cpu_fallback: When a ``cuda`` request finds no GPU, run on
            the CPU instead of failing. Serialized on the wire as
            ``allowCpuFallback``. Defaults to True.
        start_seconds: Seconds to skip before the clip. Serialized on
            the wire as ``startSeconds``. Defaults to 0.
        duration_seconds: Seconds of clip to matte, or None for the
            rest of the video. Serialized as ``durationSeconds``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")
    start_seconds: float = Field(default=0.0, ge=0, alias="startSeconds")
    duration_seconds: float | None = Field(default=None, gt=0, alias="durationSeconds")


class MatteResponse(BaseModel):
    """Result of the matte operation.

    Attributes:
        outputs: File path under the key ``alpha``; the finished
            ``alpha.mp4`` inside the request's ``out_dir``. Empty when
            the operation failed before matting.
        findings: Findings the operation produced, for example the info
            finding with the estimated time of a CPU run.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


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
            matte codes; see the task report).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def _effective_device(params: MatteRequest) -> tuple[str, Finding | None]:
    """Resolve the requested device to ``cuda`` or ``cpu`` for this run.

    Args:
        params: Validated matte params.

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


def _run_matte(
    source: Path,
    output: Path,
    *,
    device: str,
    start_seconds: float,
    duration_seconds: float | None,
    models_dir: Path,
) -> MatteRunReport:
    """Run BiRefNet over one video (the lazy ML boundary).

    Args:
        source: Input video path.
        output: Alpha video path, inside the request tmp folder.
        device: ``cuda`` or ``cpu``.
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to matte, or None for the rest.
        models_dir: BiRefNet download cache.

    Returns:
        The frames written, loop seconds, and device used.
    """
    return run_matte(
        source,
        output,
        device=device,
        start_seconds=start_seconds,
        duration_seconds=duration_seconds,
        models_dir=models_dir,
        log=lambda message: log_stderr("info", message, operation="matte"),
    )


@node("matte", MatteRequest, MatteResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def matte_handler(params: MatteRequest, request: BridgeRequest) -> MatteResponse:
    """Matte the ``video`` input into ``out_dir/alpha.mp4`` and report it.

    The alpha is written to ``tmp_dir`` first and moved at the end, so a
    killed matte never leaves a half-written file in ``out_dir``. GPU
    runs hold the shared GPU lock; CPU runs report an info finding with
    the estimated run time for the frame count.

    Args:
        params: Validated matte params.
        request: The full bridge request, for the video input and the
            output folders.

    Returns:
        A response whose ``alpha`` path is the finished matte, or one
        error finding (and no outputs) for a missing input, a refused
        ``cuda`` request, missing weights, or a missing ML stack.
    """
    video_path_value = request.inputs.get("video")
    if video_path_value is None:
        return MatteResponse(
            outputs={},
            findings=[
                _error_finding(
                    MISSING_INPUT_CODE,
                    "The matte operation has no video input.",
                    "Connect a video asset to the video input of the matte node.",
                )
            ],
        )
    device, device_error = _effective_device(params)
    if device_error is not None:
        return MatteResponse(outputs={}, findings=[device_error])

    log_stderr("info", "Matte operation running.", operation="matte", device=device)
    tmp_path = Path(request.tmp_dir) / "alpha.mp4"
    out_path = Path(request.out_dir) / "alpha.mp4"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if device == "cuda":
            with gpu_lock():
                report = _run_matte(
                    Path(video_path_value),
                    tmp_path,
                    device=device,
                    start_seconds=params.start_seconds,
                    duration_seconds=params.duration_seconds,
                    models_dir=DEFAULT_MODELS_DIR,
                )
        else:
            report = _run_matte(
                Path(video_path_value),
                tmp_path,
                device=device,
                start_seconds=params.start_seconds,
                duration_seconds=params.duration_seconds,
                models_dir=DEFAULT_MODELS_DIR,
            )
    except MatteWeightsError:
        return MatteResponse(
            outputs={},
            findings=[
                _error_finding(
                    WEIGHTS_CODE,
                    "The BiRefNet model weights could not be verified.",
                    "Delete ~/.cache/cutroom/models/mattehq and run again to "
                    "re-download the weights with their SHA-256 check.",
                )
            ],
        )
    except ImportError:
        return MatteResponse(
            outputs={},
            findings=[
                _error_finding(
                    ML_MISSING_CODE,
                    "The matte ML stack (torch, transformers) is not installed.",
                    "Install the ml extra in py/tools/mattehq "
                    "(uv sync --extra ml) and run again.",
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
                    f"Matte ran on the CPU rather than the GPU; "
                    f"the estimated time for {report.frames} frames is about "
                    f"{estimated:.0f} seconds."
                ),
                hint="Use device cuda on a machine with a GPU to matte faster.",
                data={
                    "reason": "cpu-fallback",
                    "device": report.device,
                    "requestedDevice": params.device,
                    "frames": report.frames,
                    "estimatedSeconds": estimated,
                },
            )
        )
    return MatteResponse(outputs={"alpha": str(out_path)}, findings=findings)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m mattehq.cutroom_node <operation>``.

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
