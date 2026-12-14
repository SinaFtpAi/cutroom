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

import shutil
import sys
from pathlib import Path
from typing import Final, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from cutroom_py.gpu import GPU_LOCK_PATH, gpu_lock
from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from mattehq.keying import normalize_color, run_chroma_key
from mattehq.mattehq import (
    DEFAULT_KEYFRAME_EVERY,
    DEFAULT_MODELS_DIR,
    LITE_INPUT_SIZE,
    MatteRunReport,
    MatteWeightsError,
    gpu_available,
    needs_gpu_probe,
    resolve_engine_choice,
    run_matte,
    run_matte_lite,
)

__all__ = [
    "CPU_FALLBACK_CODE",
    "CPU_SECONDS_PER_FRAME",
    "GPU_LOCK_PATH",
    "GPU_UNAVAILABLE_CODE",
    "KEY_CPU_SECONDS_PER_FRAME",
    "LITE_CPU_SECONDS_PER_KEYFRAME",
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

LITE_CPU_SECONDS_PER_KEYFRAME: Final = 1.0
"""Planning estimate for one BiRefNet_lite keyframe on the CPU, in seconds.

The ONNX export's own bench measured about 0.6 s per 512 px frame on an
Intel Core Ultra 9 185H; 1.0 s stays conservative for slower factory CPUs
and counts only model invocations, because skipped frames cost a blend
and a guided refine instead of a model run. ``cutroom bench`` (P8.02)
replaces this estimate with a measurement on each host.
"""

KEY_CPU_SECONDS_PER_FRAME: Final = 0.05
"""Planning estimate for one ffmpeg chroma-key frame on the CPU, in seconds.

The key engine is a decode + filter + encode pass, so its cost tracks the
frame size rather than any model; 50 ms per frame is a rough planning
number until the bench measures it per host. The info finding says
"estimated" so nobody mistakes it for a promise.
"""

class MatteRequest(BaseModel):
    """Params for the matte operation.

    Attributes:
        engine: Matte engine (task P8.07). ``auto`` is the CPU-first
            default: the ``birefnet`` torch quality engine on a GPU, the
            ``birefnet-lite-onnx`` CPU engine without one.
            ``birefnet-lite-onnx`` and ``key`` (ffmpeg chroma key) always
            run on the CPU. Defaults to ``auto``.
        device: ``auto`` picks the GPU when one is available and falls
            back to the CPU, ``cuda`` requires a GPU, and ``cpu`` forces
            the CPU. Defaults to ``auto``.
        allow_cpu_fallback: When a ``cuda`` request finds no GPU, run on
            the CPU instead of failing. Serialized on the wire as
            ``allowCpuFallback``. Defaults to True.
        keyframe_every: Lite engine only: compute the model every Nth
            frame and blend alpha between keyframes. Serialized as
            ``keyframeEvery``. Defaults to 3.
        input_size: Lite engine only: square model input in pixels, a
            multiple of 64. Serialized as ``inputSize``. Defaults to 512.
        refine: Lite engine only: guided-filter refinement of the
            upscaled alpha against the full-size frame. Defaults to True.
        key_color: Key engine only: ``green``, ``blue``, or ``0xRRGGBB``
            backdrop. Serialized as ``keyColor``. Defaults to ``green``.
        key_similarity: Key engine only: how close to the backdrop colour
            a pixel may be and still clear (0 to 1). Serialized as
            ``keySimilarity``. Defaults to 0.3.
        key_blend: Key engine only: soft edge width at the key (0 to 1).
            Serialized as ``keyBlend``. Defaults to 0.1.
        start_seconds: Seconds to skip before the clip. Serialized on
            the wire as ``startSeconds``. Defaults to 0.
        duration_seconds: Seconds of clip to matte, or None for the
            rest of the video. Serialized as ``durationSeconds``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    engine: Literal["auto", "birefnet-lite-onnx", "birefnet", "key"] = Field(default="auto")
    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")
    keyframe_every: int = Field(default=DEFAULT_KEYFRAME_EVERY, ge=1, le=600, alias="keyframeEvery")
    input_size: int = Field(default=LITE_INPUT_SIZE, ge=64, le=2048, alias="inputSize")
    refine: bool = Field(default=True)
    key_color: str = Field(default="green", alias="keyColor")
    key_similarity: float = Field(default=0.3, gt=0, le=1, alias="keySimilarity")
    key_blend: float = Field(default=0.1, ge=0, le=1, alias="keyBlend")
    start_seconds: float = Field(default=0.0, ge=0, alias="startSeconds")
    duration_seconds: float | None = Field(default=None, gt=0, alias="durationSeconds")

    @field_validator("input_size")
    @classmethod
    def _input_size_multiple_of_64(cls, value: int) -> int:
        """Require a BiRefNet input multiple of 64 (its downsampling grid).

        Args:
            value: Validated input size.

        Returns:
            The value unchanged when it is a multiple of 64.

        Raises:
            ValueError: When the size is not a multiple of 64.
        """
        if value % 64 != 0:
            msg = "inputSize must be a multiple of 64 (the BiRefNet downsampling grid)"
            raise ValueError(msg)
        return value

    @field_validator("key_color")
    @classmethod
    def _key_color_known(cls, value: str) -> str:
        """Require a backdrop colour the chroma key engine understands.

        Args:
            value: Validated key colour.

        Returns:
            The value unchanged when the colour is known.

        Raises:
            ValueError: When the colour is not green, blue, or 0xRRGGBB.
        """
        normalize_color(value)  # raises ValueError with the plain-words hint
        return value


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
    """Report whether torch sees a CUDA GPU, importing torch only there.

    Callers gate this with ``needs_gpu_probe``: the lite and key engines
    and explicit ``cpu`` runs must never probe, because the probe imports
    torch and those runs need no ML stack probe (key needs only ffmpeg).

    Returns:
        True when at least one CUDA device is usable, False when torch is
        missing or no GPU answers.
    """
    return gpu_available()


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


def _resolve_engine(params: MatteRequest) -> tuple[str, str, Finding | None]:
    """Resolve the requested engine and device to the pair that will run.

    The GPU is probed (which imports torch) only when resolution will
    read the answer, per ``needs_gpu_probe``: engine ``auto`` or
    ``birefnet`` with a device other than ``cpu``. Lite/key engines and
    explicit ``cpu`` never probe; they pass ``has_gpu=False``, which the
    branches they take ignore.

    Args:
        params: Validated matte params.

    Returns:
        The engine and device to run on and, when a ``cuda`` request must
        stop because no GPU answers and the fallback is refused, the error
        finding (``None`` to continue).
    """
    has_gpu = (
        _gpu_available() if needs_gpu_probe(params.engine, params.device) else False
    )
    engine, device, error = resolve_engine_choice(
        params.engine,
        params.device,
        has_gpu=has_gpu,
        allow_cpu_fallback=params.allow_cpu_fallback,
    )
    if error is not None:
        return engine, device, _error_finding(
            GPU_UNAVAILABLE_CODE,
            error,
            "Run with device auto or cpu, or allow the CPU fallback.",
        )
    return engine, device, None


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


def _run_matte_lite(
    source: Path,
    output: Path,
    *,
    keyframe_every: int,
    input_size: int,
    refine: bool,
    start_seconds: float,
    duration_seconds: float | None,
    models_dir: Path,
) -> MatteRunReport:
    """Run BiRefNet_lite ONNX over one video (the lazy ML boundary).

    Args:
        source: Input video path.
        output: Alpha video path, inside the request tmp folder.
        keyframe_every: Compute the model every Nth frame.
        input_size: Square model input in pixels.
        refine: Guided-filter refinement switch.
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to matte, or None for the rest.
        models_dir: Lite weights download cache.

    Returns:
        The frames written, keyframes computed, loop seconds, device cpu.
    """
    return run_matte_lite(
        source,
        output,
        keyframe_every=keyframe_every,
        input_size=input_size,
        refine=refine,
        start_seconds=start_seconds,
        duration_seconds=duration_seconds,
        models_dir=models_dir,
        log=lambda message: log_stderr("info", message, operation="matte"),
    )


def _run_chroma_key(
    source: Path,
    output: Path,
    *,
    color: str,
    similarity: float,
    blend: float,
    start_seconds: float,
    duration_seconds: float | None,
) -> MatteRunReport:
    """Run the ffmpeg chroma key over one video (no ML stack involved).

    Args:
        source: Input video path.
        output: Alpha video path, inside the request tmp folder.
        color: Backdrop colour (``green``, ``blue``, or ``0xRRGGBB``).
        similarity: How close to the colour a pixel may still clear.
        blend: Soft edge width at the key.
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to key, or None for the rest.

    Returns:
        The frames keyed, loop seconds, device cpu, engine ``key``.
    """
    return run_chroma_key(
        source,
        output,
        color=color,
        similarity=similarity,
        blend=blend,
        start_seconds=start_seconds,
        duration_seconds=duration_seconds,
        log=lambda message: log_stderr("info", message, operation="matte"),
    )


def _cpu_estimate(params: MatteRequest, report: MatteRunReport) -> tuple[float, dict[str, object]]:
    """Estimate a CPU run's seconds and build its finding data per engine.

    Args:
        params: Validated matte params (for the requested engine/device).
        report: The finished run report.

    Returns:
        The estimated seconds and the finding data dict.
    """
    data: dict[str, object] = {
        "reason": "cpu-fallback",
        "engine": report.engine,
        "device": report.device,
        "requestedDevice": params.device,
        "requestedEngine": params.engine,
        "frames": report.frames,
    }
    if report.engine == "birefnet-lite-onnx":
        estimated = report.keyframes * LITE_CPU_SECONDS_PER_KEYFRAME
        data["keyframes"] = report.keyframes
    elif report.engine == "key":
        estimated = report.frames * KEY_CPU_SECONDS_PER_FRAME
    else:
        estimated = report.frames * CPU_SECONDS_PER_FRAME
    data["estimatedSeconds"] = estimated
    return estimated, data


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
    engine, device, device_error = _resolve_engine(params)
    if device_error is not None:
        return MatteResponse(outputs={}, findings=[device_error])

    log_stderr(
        "info", "Matte operation running.", operation="matte", device=device, engine=engine
    )
    tmp_path = Path(request.tmp_dir) / "alpha.mp4"
    out_path = Path(request.out_dir) / "alpha.mp4"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if engine == "key":
            # The chroma key needs no model and no GPU lock: ffmpeg only.
            report = _run_chroma_key(
                Path(video_path_value),
                tmp_path,
                color=params.key_color,
                similarity=params.key_similarity,
                blend=params.key_blend,
                start_seconds=params.start_seconds,
                duration_seconds=params.duration_seconds,
            )
        elif engine == "birefnet-lite-onnx":
            # The lite engine is the CPU engine: ONNX Runtime on the CPU
            # provider, never the shared GPU lock.
            report = _run_matte_lite(
                Path(video_path_value),
                tmp_path,
                keyframe_every=params.keyframe_every,
                input_size=params.input_size,
                refine=params.refine,
                start_seconds=params.start_seconds,
                duration_seconds=params.duration_seconds,
                models_dir=DEFAULT_MODELS_DIR,
            )
        elif device == "cuda":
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
        estimated, estimate_data = _cpu_estimate(params, report)
        findings.append(
            Finding(
                code=CPU_FALLBACK_CODE,
                severity=Severity.INFO,
                message=(
                    f"Matte ran on the CPU with the {report.engine} engine; "
                    f"the estimated time for {report.frames} frames is about "
                    f"{estimated:.0f} seconds."
                ),
                hint="Use device cuda on a machine with a GPU to matte faster.",
                data=estimate_data,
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
