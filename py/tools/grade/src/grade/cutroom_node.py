"""The grade bridge tool: ``grade`` and ``check`` operations.

Run as ``python -m grade.cutroom_node grade`` (or ``check``), it
reads one request on stdin (architecture.md section 6). ``grade``
detects the input colour space (Rec.709, HLG, Apple Log), bakes the
technical base plus preset look into one LUT, encodes the graded
picture to ``tmp_dir``, measures the skin region there (before the
move into ``out_dir``) and flags out-of-range luma as CR-W3401.
``check`` lives in ``grade.check_operation``: it compares preview
and final regional luma at caller timestamps and writes the JSON
report grade_check wrote. Request/response models live in
``grade.grade_models`` and skin measurement in ``grade.skin``
(split out in review P4.05 finding 10); both are re-exported here
so existing imports keep working.

Finding codes CR-E3401 (undetectable input colour), CR-E3402
(missing preset LUT), CR-E3403 (unknown named look), CR-W3401 (skin
luma outside the preset range) and CR-W3402 (region luma delta over
the check maximum) are registered in the core registry
(``packages/core/src/findings/registry.ts``) with generated pages
under ``docs/findings/``.
"""

import shutil
import sys
from pathlib import Path

from cutroom_py.node import node, run  # type: ignore[import-untyped]
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr  # type: ignore[import-untyped]
from grade.check_operation import CheckRegion, CheckRequest, CheckResponse, check_handler
from grade.findings import (
    LUT_MISSING_CODE,
    REGION_DELTA_CODE,
    SKIN_LUMA_CODE,
    TOOL_VERSION,
    UNKNOWN_INPUT_CODE,
    UNKNOWN_LOOK_CODE,
)
from grade.grade_models import GradeRequest, GradeResponse, SkinRegionRequest
from grade.lut import GradeKind
from grade.pipeline import run_grade_encode
from grade.probe import ColorMetadata, InputColourError, detect_input_colour, probe_color
from grade.skin import skin_findings

__all__ = [
    "REGION_DELTA_CODE",
    "SKIN_LUMA_CODE",
    "TOOL_VERSION",
    "CheckRegion",
    "CheckRequest",
    "CheckResponse",
    "GradeRequest",
    "GradeResponse",
    "SkinRegionRequest",
    "check_handler",
    "grade_handler",
    "main",
]


def _error_finding(code: str, message: str, hint: str, data: dict[str, object]) -> Finding:
    """Build one error finding with the tool's docs-page convention.

    Args:
        code: Finding code for the failure.
        message: One sentence naming what went wrong.
        hint: One sentence saying what to do instead.
        data: Machine-readable details.

    Returns:
        The error finding.
    """
    return Finding(
        code=code,
        severity=Severity.ERROR,
        message=message,
        hint=hint,
        docs=f"docs/findings/{code}.md",
        data=data,
    )


def _resolve_kind(params: GradeRequest, metadata: ColorMetadata) -> GradeKind | Finding:
    """Resolve the effective input kind, or the error finding for auto.

    Args:
        params: Validated grade params.
        metadata: Probed source metadata.

    Returns:
        The kind to grade with, or the CR-E3401 error finding.
    """
    if params.input != "auto":
        return params.input
    try:
        return detect_input_colour(metadata)
    except InputColourError as error:
        return _error_finding(
            UNKNOWN_INPUT_CODE,
            f"Grade input colour could not be determined for the source file: {error}",
            "Set the grade input explicitly to rec709, hlg or apple-log for this footage.",
            {"colorTransfer": metadata.color_transfer, "colorPrimaries": metadata.color_primaries},
        )


@node("grade", GradeRequest, GradeResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def grade_handler(params: GradeRequest, request: BridgeRequest) -> GradeResponse:
    """Grade the ``video`` input and report skin findings on the output.

    The graded file is written to ``tmp_dir`` first and moved at the
    end, so a killed grade never leaves a half-written file in
    ``out_dir``. An optional ``matte`` input supplies the skin
    region geometry when the caller wired one.

    Args:
        params: Validated grade params.
        request: The full bridge request, for inputs and folders.

    Returns:
        The graded output path and any findings.

    Raises:
        ValueError: When the request has no ``video`` input.
    """
    video_value = request.inputs.get("video")
    if video_value is None:
        msg = "grade operation needs a 'video' input with the media path"
        raise ValueError(msg)
    source = Path(video_value)
    if params.look is not None:
        return GradeResponse(
            outputs={},
            findings=[
                _error_finding(
                    UNKNOWN_LOOK_CODE,
                    f"Named look {params.look!r} has no built-in definition in the grade tool.",
                    (
                        "Use the numeric look params (saturation, sCurveGain, warmSkin) "
                        "or a preset LUT, and set look to null."
                    ),
                    {"look": params.look},
                )
            ],
        )
    preset_lut: Path | None = None
    if params.lut is not None:
        preset_lut = Path(params.lut)
        if not preset_lut.is_file():
            return GradeResponse(
                outputs={},
                findings=[
                    _error_finding(
                        LUT_MISSING_CODE,
                        f"Preset LUT file does not exist: {params.lut}.",
                        "Point the grade lut param at an existing .cube file, or set it to null.",
                        {"lut": params.lut},
                    )
                ],
            )
    metadata = probe_color(source)
    resolved = _resolve_kind(params, metadata)
    if isinstance(resolved, Finding):
        return GradeResponse(outputs={}, findings=[resolved])
    kind = resolved
    # Night Apple Log needs the denoise before the lift (2026-11-04);
    # other kinds only when the preset asks.
    denoise = (kind == "apple-log") if params.denoise == "auto" else params.denoise == "on"
    log_stderr(
        "info",
        "Grade operation running.",
        operation="grade",
        input_kind=params.input,
        detected_kind=kind,
        exposure_stops=params.exposure_stops,
    )
    tmp_dir = Path(request.tmp_dir)
    out_dir = Path(request.out_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_path = tmp_dir / "graded.mp4"
    out_path = out_dir / "graded.mp4"
    run_grade_encode(
        source,
        tmp_path,
        kind=kind,
        metadata=metadata,
        exposure_stops=params.exposure_stops,
        saturation=params.saturation,
        s_curve_gain=params.s_curve_gain,
        warm_skin=params.warm_skin,
        denoise=denoise,
        preset_lut=preset_lut,
        lut_dir=tmp_dir,
    )
    matte_value = request.inputs.get("matte")
    matte_path = Path(matte_value) if matte_value is not None else None
    # Measure skin on the tmp path before the move (architecture
    # section 6 move-at-the-end): a probe failure here must never
    # leave a finished file sitting under its final name.
    findings = skin_findings(params, tmp_path, metadata, matte_path)
    shutil.move(str(tmp_path), str(out_path))
    return GradeResponse(outputs={"graded": str(out_path)}, findings=findings)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m grade.cutroom_node <operation>``.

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
