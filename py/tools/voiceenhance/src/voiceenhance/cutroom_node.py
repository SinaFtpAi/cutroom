"""The voiceenhance bridge tool: one ``enhance`` operation.

Run as ``python -m voiceenhance.cutroom_node enhance``, it reads
one request on stdin (architecture.md section 6), enhances the
``audio`` input with ClearVoice, writes the wav to ``tmp_dir``,
moves it into ``out_dir``, and answers with the single JSON
response.

In a compiled plan this operation is off unless the preset names
``nodes.voice-enhance.engine`` (task P8.11); when on, it runs after
``voice-clean`` on the cut audio, never on a raw take.

The enhancement itself is imported lazily inside
:func:`_run_enhancement`, so generating this tool's JSON Schemas
never loads torch, ClearVoice or model weights (task P2.09).
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Final

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, run  # type: ignore[import-untyped]
from cutroom_py.protocol import BridgeRequest, Finding, log_stderr  # type: ignore[import-untyped]

if TYPE_CHECKING:
    from voiceenhance.enhance import EnhanceReport

__all__ = [
    "TOOL_VERSION",
    "EnhanceRequest",
    "EnhanceResponse",
    "enhance_handler",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Voiceenhance tool version reported in every bridge response."""

DEFAULT_MODEL: Final = "MossFormer2_SE_48K"
"""The model the Studio test measured; see :mod:`voiceenhance.enhance`."""


class EnhanceRequest(BaseModel):
    """Params for the enhance operation.

    Attributes:
        model: ClearVoice model name to run. Defaults to the
            MossFormer2 model the Studio test measured.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    model: str = Field(default=DEFAULT_MODEL, min_length=1)


class EnhanceResponse(BaseModel):
    """Result of the enhance operation.

    Attributes:
        outputs: File path under the key ``enhanced``; the finished
            ``enhanced.wav`` inside the request's ``out_dir``.
        findings: Findings the operation produced; a successful
            enhancement produces none, so this stays empty.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _run_enhancement(source: Path, output: Path, model: str) -> EnhanceReport:
    """Run the real ClearVoice enhancement (the lazy ML boundary).

    Args:
        source: Input wav file.
        output: Enhanced wav to write in ``tmp_dir``.
        model: ClearVoice model name.

    Returns:
        The measured wall time and peak VRAM of the run.
    """
    from voiceenhance.enhance import enhance_file

    return enhance_file(source, output, model)


@node("enhance", EnhanceRequest, EnhanceResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def enhance_handler(params: EnhanceRequest, request: BridgeRequest) -> EnhanceResponse:
    """Enhance the ``audio`` input and report the finished wav path.

    The enhanced file is written to ``tmp_dir`` first and moved at
    the end, so a killed run never leaves a half-written file in
    ``out_dir``.

    Args:
        params: Validated enhance params.
        request: The full bridge request, for the audio input and
            the output folders.

    Returns:
        A response whose ``enhanced`` path is the finished wav.

    Raises:
        ValueError: When the request has no ``audio`` input.
    """
    audio_path_value = request.inputs.get("audio")
    if audio_path_value is None:
        msg = "enhance operation needs an 'audio' input with the wav path"
        raise ValueError(msg)

    log_stderr(
        "info",
        "Voice enhancement running.",
        operation="enhance",
        model=params.model,
    )
    source = Path(audio_path_value)
    tmp_path = Path(request.tmp_dir) / "enhanced.wav"
    out_path = Path(request.out_dir) / "enhanced.wav"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    report = _run_enhancement(source, tmp_path, params.model)
    shutil.move(str(tmp_path), str(out_path))
    log_stderr(
        "info",
        "Voice enhancement done.",
        operation="enhance",
        seconds=report.seconds,
        peak_vram_gib=report.peak_vram_gib,
    )
    return EnhanceResponse(outputs={"enhanced": str(out_path)})


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m voiceenhance.cutroom_node <operation>``.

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
