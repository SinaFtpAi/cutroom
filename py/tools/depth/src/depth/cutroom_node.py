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

import fcntl
import shutil
import sys
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Final, Literal

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from depth.depth import (
    CHECKPOINT_PATH,
    CHECKPOINT_SHA256,
    VDA_DIR,
    DepthSetupError,
    run_depth,
    sha256_file,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

__all__ = [
    "CHECKPOINT_PATH",
    "CPU_FALLBACK_CODE",
    "CPU_SECONDS_PER_FRAME",
    "EXPECTED_CHECKPOINT_SHA256",
    "MISSING_INPUT_CODE",
    "SETUP_MISSING_CODE",
    "TOOL_VERSION",
    "VDA_DIR",
    "DepthRequest",
    "DepthResponse",
    "DepthRunReport",
    "depth_handler",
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

GPU_LOCK_PATH: Final = Path.home() / ".cache" / "sina-tools" / "gpu.lock"
"""Shared GPU lock file (architecture.md section 9), taken by GPU runs."""


class DepthRequest(BaseModel):
    """Params for the depth operation.

    Attributes:
        device: ``auto``, ``cuda``, or ``cpu``. Defaults to ``auto``.
        allow_cpu_fallback: When a ``cuda`` request finds no GPU, run on
            the CPU instead of failing. Serialized on the wire as
            ``allowCpuFallback``. Defaults to True.
        max_res: Long side of the decoded frames in pixels, as upstream
            caps it. Serialized on the wire as ``maxRes``. Defaults to
            1280, the upstream default.
        grayscale: Write the depth video in grayscale instead of the
            inferno colour map. Defaults to False.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")
    max_res: int = Field(default=1280, gt=0, alias="maxRes")
    grayscale: bool = Field(default=False)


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
    setup_error = _setup_error()
    if setup_error is not None:
        return DepthResponse(outputs={}, findings=[setup_error])

    log_stderr("info", "Depth operation running.", operation="depth", device=device)
    tmp_dir = Path(request.tmp_dir)
    out_dir = Path(request.out_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    try:
        if device == "cuda":
            with gpu_lock():
                report = _run_depth(
                    Path(video_path_value),
                    tmp_dir,
                    max_res=params.max_res,
                    grayscale=params.grayscale,
                    device=device,
                    vda_dir=VDA_DIR,
                    checkpoint_path=CHECKPOINT_PATH,
                )
        else:
            report = _run_depth(
                Path(video_path_value),
                tmp_dir,
                max_res=params.max_res,
                grayscale=params.grayscale,
                device=device,
                vda_dir=VDA_DIR,
                checkpoint_path=CHECKPOINT_PATH,
            )
    except DepthSetupError:
        return DepthResponse(outputs={}, findings=[_setup_error() or _error_finding(
            SETUP_MISSING_CODE,
            "The Video Depth Anything setup vanished during the run.",
            "Run bash py/tools/depth/setup.sh and run again.",
        )])
    shutil.move(str(report.depth_path), str(out_dir / report.depth_path.name))
    if report.source_path.is_file():
        shutil.move(str(report.source_path), str(out_dir / report.source_path.name))

    findings: list[Finding] = []
    if device == "cpu":
        estimated = report.frames * CPU_SECONDS_PER_FRAME
        findings.append(
            Finding(
                code=CPU_FALLBACK_CODE,
                severity=Severity.INFO,
                message=(
                    f"Depth ran on the CPU rather than the GPU; "
                    f"the estimated time for {report.frames} frames is about "
                    f"{estimated:.0f} seconds."
                ),
                hint="Use device cuda on a machine with a GPU to run depth faster.",
                data={
                    "reason": "cpu-fallback",
                    "device": device,
                    "requestedDevice": params.device,
                    "frames": report.frames,
                    "estimatedSeconds": estimated,
                },
            )
        )
    return DepthResponse(
        outputs={
            "depth": str(out_dir / report.depth_path.name),
            "source": str(out_dir / report.source_path.name),
        },
        findings=findings,
    )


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
