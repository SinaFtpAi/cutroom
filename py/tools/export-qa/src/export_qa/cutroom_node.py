"""The export_qa bridge operation: one request in, ``export-qa-report.json`` out.

This module is the Cutroom adapter for the export QA tool
(architecture section 6, task P3.09). Run as
``python -m export_qa.cutroom_node check``, it reads one bridge
request on stdin, checks the ``video`` input against the delivery
profile in the params (the Studio ``export_qa.py`` gate, ported in
:mod:`export_qa.checks`), writes the report JSON into ``tmp_dir``,
moves it into ``out_dir``, and answers with the single JSON
response. Failed hard checks become error findings (codes
``CR-E7001`` to ``CR-E7005``) while the report still ships, so the
run keeps the evidence of why the export was refused; a missing
video input is ``CR-E7000`` and a tool failure is ``CR-E2001``.
These codes are local to this tool until the core registry gains
the export-QA range (root follow-up, task P3.09 report).

The interim Python tool serves until the TypeScript port replaces
it in P6.06 (ruling R-15).
"""

import json
import shutil
import sys
from dataclasses import asdict
from pathlib import Path
from typing import Final

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from pydantic import BaseModel, ConfigDict, Field

from export_qa.checks import (
    Check,
    CommandRunner,
    ExportTarget,
    QaToolError,
    run_export_checks,
)

__all__ = [
    "TOOL_VERSION",
    "ExportQaRequest",
    "ExportQaResponse",
    "export_qa_handler",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Export-QA tool version reported in every bridge response."""

_MISSING_INPUT_CODE: Final = "CR-E7000"
"""Finding code for a request without the declared ``video`` input."""

_TOOL_FAILURE_CODE: Final = "CR-E2001"
"""Finding code for a tool failure that produced no checks at all."""

_CHECK_CODES: Final[dict[str, str]] = {
    "container": "CR-E7001",
    "video_stream": "CR-E7001",
    "audio_stream": "CR-E7001",
    "video_codec": "CR-E7002",
    "resolution": "CR-E7002",
    "fps": "CR-E7002",
    "pixel_format": "CR-E7002",
    "color_primaries": "CR-E7002",
    "color_transfer": "CR-E7002",
    "color_space": "CR-E7002",
    "color_range": "CR-E7002",
    "head_tail_black": "CR-E7003",
    "head_tail_freeze": "CR-E7003",
    "audio_codec": "CR-E7004",
    "audio_sample_rate": "CR-E7004",
    "audio_channels": "CR-E7004",
    "loudness": "CR-E7005",
    "true_peak": "CR-E7005",
}
"""Finding code per failed check name, grouped by gate area."""

_CHECK_HINTS: Final[dict[str, str]] = {
    "CR-E7001": "Re-export the final so the container and streams match the delivery profile.",
    "CR-E7002": "Re-encode the final at the delivery size, frame rate and colour tags.",
    "CR-E7003": "Fix the head or tail of the edit so no black or frozen frames remain.",
    "CR-E7004": "Re-encode the final audio at the delivery codec, sample rate and channels.",
    "CR-E7005": "Re-master the audio to the preset loudness and true-peak ceiling, then re-encode.",
}
"""Fix hint per finding code group."""


class ExportQaRequest(BaseModel):
    """Params for the check operation.

    Attributes:
        width: Expected displayed width in pixels.
        height: Expected displayed height in pixels.
        fps: Expected frame rate.
        pixel_format: Expected pixel format. Serialized on the wire
            as ``pixelFormat``.
        video_codec: Expected video codec name. Serialized as
            ``videoCodec``.
        audio_codec: Expected audio codec name. Serialized as
            ``audioCodec``.
        sample_rate: Expected audio sample rate in Hz. Serialized
            as ``sampleRate``.
        channels: Expected audio channel count.
        loudness: Expected integrated loudness in LUFS.
        loudness_tolerance: Allowed distance from the loudness
            target in LU. Serialized as ``loudnessTolerance``.
        true_peak_max_db: Highest allowed true peak in dBTP.
            Serialized as ``truePeakMaxDb``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    width: int = Field(default=1080, ge=1)
    height: int = Field(default=1920, ge=1)
    fps: float = Field(default=30.0, gt=0)
    pixel_format: str = Field(default="yuv420p", alias="pixelFormat", min_length=1)
    video_codec: str = Field(default="h264", alias="videoCodec", min_length=1)
    audio_codec: str = Field(default="aac", alias="audioCodec", min_length=1)
    sample_rate: int = Field(default=48_000, alias="sampleRate", ge=1)
    channels: int = Field(default=2, ge=1)
    loudness: float = Field(default=-14.0)
    loudness_tolerance: float = Field(default=1.0, alias="loudnessTolerance", ge=0)
    true_peak_max_db: float = Field(default=-1.0, alias="truePeakMaxDb")


class ExportQaResponse(BaseModel):
    """Result of the check operation.

    Attributes:
        outputs: File path under the key ``report``; the finished
            ``export-qa-report.json`` inside the request's
            ``out_dir``. Empty when no checks could run.
        findings: One error finding per failed hard check; empty
            when the export passes.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _finding_for_check(check: Check) -> Finding:
    """Map one failed check to its error finding.

    Args:
        check: The failed check to report.

    Returns:
        The error finding naming the check and its measured detail.
    """
    code = _CHECK_CODES.get(check.name, "CR-E7002")
    return Finding(
        code=code,
        severity=Severity.ERROR,
        message=f"Export QA check '{check.name}' failed: {check.detail}.",
        hint=_CHECK_HINTS.get(code, _CHECK_HINTS["CR-E7002"]),
        data={"check": check.name},
    )


@node("check", ExportQaRequest, ExportQaResponse, tool_version=TOOL_VERSION)
def export_qa_handler(
    params: ExportQaRequest,
    request: BridgeRequest,
    *,
    runner: CommandRunner | None = None,
) -> ExportQaResponse:
    """Check the ``video`` input against the delivery profile and write the report.

    The report is written to ``tmp_dir`` first and moved at the end,
    so a killed check run never leaves a half-written report in
    ``out_dir``. Failed checks still ship the report: the findings
    carry the refusal and the report carries every measured check.

    Args:
        params: The validated delivery profile.
        request: The full bridge request, for inputs and folders.
        runner: Media command runner; defaults to the real
            subprocess runner. Tests pass a fake.

    Returns:
        A response whose ``report`` output is the finished report,
        with one error finding per failed hard check.
    """
    video_value = request.inputs.get("video")
    if video_value is None:
        return ExportQaResponse(
            outputs={},
            findings=[
                Finding(
                    code=_MISSING_INPUT_CODE,
                    severity=Severity.ERROR,
                    message="The export-qa operation has no video input.",
                    hint=(
                        "Connect the finished video asset to the video input "
                        "of the export-qa node."
                    ),
                    data={"reason": "missing-input", "input": "video"},
                )
            ],
        )
    target = ExportTarget(
        width=params.width,
        height=params.height,
        fps=params.fps,
        pixel_format=params.pixel_format,
        video_codec=params.video_codec,
        audio_codec=params.audio_codec,
        sample_rate=params.sample_rate,
        channels=params.channels,
        loudness=params.loudness,
        loudness_tolerance=params.loudness_tolerance,
        true_peak_max=params.true_peak_max_db,
    )
    video_path = Path(video_value)
    try:
        checks = run_export_checks(video_path, target, runner)
    except QaToolError as error:
        log_stderr("error", f"Export QA could not run: {error}", operation="check")
        return ExportQaResponse(
            outputs={},
            findings=[
                Finding(
                    code=_TOOL_FAILURE_CODE,
                    severity=Severity.ERROR,
                    message=f"Export QA could not run: {error}.",
                    hint=(
                        "Check that the video file exists and FFmpeg is "
                        "installed, then run again."
                    ),
                    data={"error": str(error)},
                )
            ],
        )
    errors = [check.name for check in checks if check.hard and not check.ok]
    report_data = {
        "file": str(video_path.resolve()),
        "ok": not errors,
        "target": asdict(target),
        "checks": [asdict(check) for check in checks],
        "errors": errors,
        "warnings": [],
    }
    tmp_path = Path(request.tmp_dir) / "export-qa-report.json"
    out_path = Path(request.out_dir) / "export-qa-report.json"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(json.dumps(report_data, indent=2) + "\n", encoding="utf-8")
    shutil.move(str(tmp_path), str(out_path))
    log_stderr(
        "info",
        f"Export QA {'passed' if not errors else 'failed'}: "
        f"{len(checks)} checks, {len(errors)} failed.",
        operation="check",
    )
    return ExportQaResponse(
        outputs={"report": str(out_path)},
        findings=[_finding_for_check(check) for check in checks if check.hard and not check.ok],
    )


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m export_qa.cutroom_node <operation>``.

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
