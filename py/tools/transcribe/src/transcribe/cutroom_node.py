"""The transcribe bridge operation: one request in, ``transcript.json`` out.

This module is the Cutroom adapter for the transcribe tool (architecture
section 6, task P2.07). Run as ``python -m transcribe.cutroom_node
transcribe``, it reads one bridge request on stdin, transcribes the
``audio`` input with the engine the preset chose (``local`` Taraneh on
this machine, or the ``gemini`` cloud engine through OpenRouter), writes
``transcript.json`` into ``tmp_dir``, moves it into ``out_dir``, and
answers with the single JSON response on stdout.

Heavy imports stay inside the handler: importing this module (which
``python -m cutroom_py.schema transcribe`` does on machines that may have
no ML stack at all) loads only pydantic and the bridge protocol, never
torch or a model engine.
"""

# cutroom_py ships no py.typed marker (pyproject.toml points mypy at its
# source for the in-tool run); this line keeps the workspace-root run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Final, Literal

if TYPE_CHECKING:
    from collections.abc import Callable

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from pydantic import BaseModel, ConfigDict, Field

__all__ = [
    "TOOL_VERSION",
    "TranscribeRequest",
    "TranscribeResponse",
    "main",
    "transcribe_handler",
]

TOOL_VERSION: Final = "0.1.0"
"""Transcribe tool version reported in every bridge response."""

_MISSING_INPUT_CODE: Final = "CR-E2101"
"""Finding code for a request without the declared ``audio`` input."""

_INVALID_PARAMS_CODE: Final = "CR-E2102"
"""Finding code for params that combine options from different engines."""

_GPU_UNAVAILABLE_CODE: Final = "CR-E2103"
"""Finding code for a ``cuda`` request on a machine with no GPU."""

_GPU_FALLBACK_CODE: Final = "CR-W2103"
"""Warning code for a ``cuda`` request that fell back to the CPU."""


class TranscribeRequest(BaseModel):
    """Params for the transcribe operation.

    Attributes:
        engine: ``local`` for the Taraneh model on this machine, or
            ``gemini`` for the OpenRouter cloud engine. Defaults to
            ``local``.
        model: OpenRouter model id override; only the ``gemini`` engine
            accepts one. Unset means the config file's model.
        device: ``auto`` lets the local engine pick, ``cuda`` requires a
            GPU and ``cpu`` forces the CPU. Only the ``local`` engine
            accepts a device other than ``auto``. Defaults to ``auto``.
        allow_cpu_fallback: When a ``cuda`` request finds no GPU, run on
            the CPU instead of failing. Serialized on the wire as
            ``allowCpuFallback``. Defaults to True.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    engine: Literal["local", "gemini"] = Field(default="local")
    model: str | None = Field(default=None, min_length=1)
    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")


class TranscribeResponse(BaseModel):
    """Result of the transcribe operation.

    Attributes:
        outputs: File path under the key ``transcript``; the finished
            ``transcript.json`` inside the request's ``out_dir``. Empty
            when the operation failed before transcribing.
        findings: Findings the operation produced, for example the
            warning when a ``cuda`` request fell back to the CPU.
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
        import torch  # noqa: PLC0415 heavy import stays lazy, see module docstring
    except (ImportError, OSError, RuntimeError):
        return False
    return bool(torch.cuda.is_available())


def _error_finding(code: str, message: str, hint: str, data: dict[str, object]) -> Finding:
    """Build one error finding for a request the handler refuses.

    Args:
        code: Registry code (``CR-E2xxx`` until Lane A registers the
            transcribe codes).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.
        data: Machine-readable details attached to the finding.

    Returns:
        The error finding.
    """
    return Finding(
        code=code,
        severity=Severity.ERROR,
        message=message,
        hint=hint,
        data=data,
    )


def _param_error(params: TranscribeRequest) -> Finding | None:
    """Find params that mix options from two engines, if any.

    Args:
        params: Validated transcribe params.

    Returns:
        The error finding for the bad combination, or None when the
        combination is one an engine accepts.
    """
    if params.engine == "local" and params.model is not None:
        return _error_finding(
            _INVALID_PARAMS_CODE,
            "A model override was given for the local engine.",
            "Remove the model override, or use the gemini engine for a cloud model.",
            {"reason": "model-for-local-engine", "model": params.model},
        )
    if params.engine == "gemini" and params.device != "auto":
        return _error_finding(
            _INVALID_PARAMS_CODE,
            "A device was given for the gemini engine.",
            "Remove the device, or use the local engine for a device choice.",
            {"reason": "device-for-gemini-engine", "device": params.device},
        )
    return None


def _effective_device(
    params: TranscribeRequest, findings: list[Finding]
) -> tuple[str, Finding | None]:
    """Resolve the device the local engine should run with.

    A ``cuda`` request with no GPU either falls back to the CPU with a
    warning (when the caller allowed it) or stops the run with an error,
    so a preset never silently runs somewhere else than it asked.

    Args:
        params: Validated transcribe params.
        findings: Findings collected so far; the fallback warning is
            appended here.

    Returns:
        The device to configure and, when the run must stop, the error
        finding (``None`` to continue).
    """
    if params.engine != "local" or params.device != "cuda" or _gpu_available():
        return params.device, None
    if not params.allow_cpu_fallback:
        return params.device, _error_finding(
            _GPU_UNAVAILABLE_CODE,
            "CUDA was requested but no GPU is available on this machine.",
            "Run with device auto or cpu, or allow the CPU fallback.",
            {"reason": "gpu-unavailable", "device": params.device},
        )
    findings.append(
        Finding(
            code=_GPU_FALLBACK_CODE,
            severity=Severity.WARNING,
            message="CUDA was requested but no GPU is available; running on the CPU instead.",
            hint="This run will be slower; use device cpu to make the choice explicit.",
            data={"reason": "gpu-unavailable-fallback", "device": params.device},
        )
    )
    return "cpu", None


def _local_engine_name(params: TranscribeRequest, gpu_available: Callable[[], bool]) -> str:
    """Maps bridge params to the app engine name for this run.

    The bridge contract stays ``local``/``gemini`` (unchanged by task
    P8.04), so the CPU default lives here: a local run that will
    execute on the CPU uses ``taraneh-ct2-int8``, while a run with a
    GPU keeps the float16 taraneh engine. ``auto`` therefore probes
    for a GPU; ``gemini`` never does.

    Args:
        params: Validated params, with ``device`` already resolved by
            ``_effective_device`` (a refused or fallen-back cuda
            request arrives here as ``cpu``).
        gpu_available: Probe consulted only for ``device: auto``.

    Returns:
        The app engine name: ``gemini``, ``taraneh`` or
        ``taraneh-ct2-int8``.
    """
    if params.engine == "gemini":
        return "gemini"
    if params.device == "cpu":
        return "taraneh-ct2-int8"
    if params.device == "auto" and not gpu_available():
        return "taraneh-ct2-int8"
    return "taraneh"


@node("transcribe", TranscribeRequest, TranscribeResponse, tool_version=TOOL_VERSION)
def transcribe_handler(params: TranscribeRequest, request: BridgeRequest) -> TranscribeResponse:
    """Transcribe the ``audio`` input and move ``transcript.json`` to ``out_dir``.

    The transcript is written to ``tmp_dir`` first and moved at the end,
    so a killed run never leaves a half-written file in ``out_dir``
    (architecture section 6). The ``local`` engine maps to the tool's
    taraneh engine on a GPU and to ``taraneh-ct2-int8`` on the CPU (task
    P8.04, see ``_local_engine_name``); ``gemini`` goes through the app's
    cloud path, whose
    key comes from the ``OPENROUTER_API_KEY`` environment variable or
    ``py/tools/openrouter/.env`` by name and is never printed.

    Args:
        params: Validated transcribe params.
        request: The full bridge request, for its inputs and folders.

    Returns:
        A response whose ``transcript`` output is the finished file, or
        an error finding (and no outputs) for a missing input, an invalid
        engine combination, or a refused ``cuda`` request.
    """
    log_stderr(
        "info",
        "Transcribe operation running.",
        operation="transcribe",
        engine=params.engine,
    )
    audio = request.inputs.get("audio")
    if audio is None:
        return TranscribeResponse(
            outputs={},
            findings=[
                _error_finding(
                    _MISSING_INPUT_CODE,
                    "The transcribe operation has no audio input.",
                    "Connect an audio asset to the audio input of the transcribe node.",
                    {"reason": "missing-input", "input": "audio"},
                )
            ],
        )
    param_error = _param_error(params)
    if param_error is not None:
        return TranscribeResponse(outputs={}, findings=[param_error])
    findings: list[Finding] = []
    device, device_error = _effective_device(params, findings)
    if device_error is not None:
        return TranscribeResponse(outputs={}, findings=[device_error])

    # Lazy imports: loading the app pulls the audio, glossary and engine
    # machinery, which schema generation must never trigger.
    from transcribe.cli import App  # noqa: PLC0415
    from transcribe.config import SettingsLoader  # noqa: PLC0415

    settings = SettingsLoader().load().model_copy(update={"device": device})
    app = App(settings)
    effective = params.model_copy(update={"device": device})
    engine_name = _local_engine_name(effective, _gpu_available)
    model = params.model if params.engine == "gemini" else None
    tmp_path = Path(request.tmp_dir) / "transcript.json"
    out_path = Path(request.out_dir) / "transcript.json"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    app.run(Path(audio), tmp_path, engine_name, model=model)
    shutil.move(str(tmp_path), str(out_path))
    return TranscribeResponse(outputs={"transcript": str(out_path)}, findings=findings)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m transcribe.cutroom_node <operation>``.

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
    return run(arguments[0])


if __name__ == "__main__":
    raise SystemExit(main())
