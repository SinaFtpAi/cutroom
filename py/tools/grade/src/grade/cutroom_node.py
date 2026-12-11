"""The grade bridge tool: ``grade`` and ``check`` operations.

Run as ``python -m grade.cutroom_node grade`` (or ``check``), it
reads one request on stdin (architecture.md section 6). ``grade``
detects the input colour space (Rec.709, HLG, Apple Log), bakes the
technical base plus preset look into one LUT, encodes the graded
picture to ``tmp_dir``, measures the skin region there (before the
move into ``out_dir``) and flags out-of-range luma as CR-W3401.
``check`` lives in ``grade.check_operation``: it compares preview
and final regional luma at caller timestamps and writes the JSON
report grade_check wrote.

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
from typing import Final, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.node import node, run  # type: ignore[import-untyped]
from cutroom_py.protocol import BridgeRequest, Finding, Location, Severity, log_stderr  # type: ignore[import-untyped]
from grade.check_operation import CheckRegion, CheckRequest, CheckResponse, check_handler
from grade.findings import (
    LUT_MISSING_CODE,
    REGION_DELTA_CODE,
    SKIN_LUMA_CODE,
    TOOL_VERSION,
    UNKNOWN_INPUT_CODE,
    UNKNOWN_LOOK_CODE,
)
from grade.lut import GradeKind
from grade.pipeline import run_grade_encode
from grade.probe import (
    ColorMetadata,
    InputColourError,
    crop_pixels,
    detect_input_colour,
    measure_region,
    media_duration_seconds,
    probe_color,
    skin_region_from_matte,
)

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

CENTRE_SKIN_REGION: Final = (0.35, 0.15, 0.30, 0.30)
"""Fallback skin region when no param or matte names one: the
centred upper-middle crop the color-grade skill uses for skin."""

_SKIN_SAMPLE_FRACTIONS: Final = (0.1, 0.5, 0.9)
"""Skin sample points as duration fractions, spread over the grade."""


class SkinRegionRequest(BaseModel):
    """Normalized skin rectangle inside the frame.

    Attributes:
        x: Left edge as a frame fraction, 0..1.
        y: Top edge as a frame fraction, 0..1.
        width: Rectangle width as a frame fraction, 0..1.
        height: Rectangle height as a frame fraction, 0..1.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    width: float = Field(gt=0, le=1)
    height: float = Field(gt=0, le=1)

    @model_validator(mode="after")
    def _inside_frame(self) -> "SkinRegionRequest":
        """Keep the rectangle inside the normalized frame."""
        if self.x + self.width > 1 or self.y + self.height > 1:
            msg = "skin region must lie within the frame (x + width and y + height at most 1)"
            raise ValueError(msg)
        return self

    def as_tuple(self) -> tuple[float, float, float, float]:
        """Return the rectangle as an (x, y, width, height) tuple.

        Returns:
            The normalized rectangle.
        """
        return (self.x, self.y, self.width, self.height)


class GradeRequest(BaseModel):
    """Params for the grade operation.

    Attributes:
        input: Input colour selection: ``auto`` to detect it, or one
            explicit kind. Serialized on the wire as ``input``.
        lut: Optional preset ``.cube`` path applied after the base.
        look: Optional named look; no built-in looks exist yet, so a
            name reports CR-E3403 (use the numeric look params).
        skin_check: Measure skin luma on the graded output.
            Serialized as ``skinCheck``.
        saturation: Look saturation multiplier; 1 is neutral.
        s_curve_gain: Look S-curve gain; 1 is neutral. Serialized as
            ``sCurveGain``.
        warm_skin: Warm midtone amount 0..1. Serialized as
            ``warmSkin``.
        exposure_stops: Linear-light exposure before the tone map
            for this one invocation; applies to HLG and Apple Log
            only and is ignored for Rec.709 input, which is already
            display-referred. Serialized as ``exposureStops``. One
            invocation grades one file (one shot): a reel whose
            shots need different exposures grades each shot with its
            own call, because this scalar is whole-file.
        denoise: Light 16-bit denoise before grading: ``auto`` for
            the per-kind default (on for Apple Log, off otherwise),
            ``on`` or ``off`` to force it.
        skin_luma_min: Lowest acceptable skin luma (0..1 display).
            Serialized as ``skinLumaMin``.
        skin_luma_max: Highest acceptable skin luma. Serialized as
            ``skinLumaMax``.
        skin_region: Explicit normalized skin rectangle, or None to
            use the matte input or the centre box. Serialized as
            ``skinRegion``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    input: Literal["auto", "rec709", "hlg", "apple-log"] = Field(default="auto")
    lut: str | None = Field(default=None, min_length=1)
    look: str | None = Field(default=None, min_length=1)
    skin_check: bool = Field(default=True, alias="skinCheck")
    saturation: float = Field(default=1.0, ge=0, le=3)
    s_curve_gain: float = Field(default=1.0, ge=0, le=3, alias="sCurveGain")
    warm_skin: float = Field(default=0.0, ge=0, le=1, alias="warmSkin")
    exposure_stops: float = Field(
        default=0.0,
        ge=-6,
        le=6,
        alias="exposureStops",
        description=(
            "Linear-light exposure before the tone map; applies to HLG and Apple Log "
            "only, ignored for Rec.709 input."
        ),
    )
    denoise: Literal["auto", "on", "off"] = Field(default="auto")
    skin_luma_min: float = Field(default=0.35, ge=0, le=1, alias="skinLumaMin")
    skin_luma_max: float = Field(default=0.75, ge=0, le=1, alias="skinLumaMax")
    skin_region: SkinRegionRequest | None = Field(default=None, alias="skinRegion")

    @model_validator(mode="after")
    def _skin_range_ordered(self) -> "GradeRequest":
        """Keep the skin luma range ordered so flags stay meaningful."""
        if self.skin_luma_min > self.skin_luma_max:
            msg = "skinLumaMin must not be above skinLumaMax"
            raise ValueError(msg)
        return self


class GradeResponse(BaseModel):
    """Result of the grade operation.

    Attributes:
        outputs: File path under the key ``graded``; empty when an
            error finding already explains the failure.
        findings: Findings from the grade, including CR-W3401 skin
            warnings on success.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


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


def _skin_findings(
    params: GradeRequest,
    graded_path: Path,
    source_metadata: ColorMetadata,
    matte_path: Path | None,
) -> list[Finding]:
    """Measure graded skin luma and flag samples outside the preset range.

    The region resolves explicit param first, then the matte head
    box, then the centre box; timestamps spread over the graded
    file (playbook 2026-11-18: measure the face on the real frames,
    not a single guessed still). The matte region is derived per
    sampled timestamp, because the head moves between the 10%, 50%
    and 90% samples and a region frozen at the first sample would
    measure background by the last one.

    Args:
        params: Validated grade params carrying the skin settings.
        graded_path: The graded output file to measure.
        source_metadata: Probed source metadata (frame size).
        matte_path: Optional matte input for the region geometry.

    Returns:
        One CR-W3401 warning per out-of-range sample, each stamped
        with ``regionSource`` (and ``matteFallback`` when an empty
        matte degraded the region to the centre box).
    """
    if not params.skin_check:
        return []
    output_metadata = probe_color(graded_path)
    duration = media_duration_seconds(graded_path)
    fractions = _SKIN_SAMPLE_FRACTIONS if duration > 0 else (0.0,)
    timestamps = [duration * fraction for fraction in fractions]
    findings: list[Finding] = []
    matte_fallback_warned = False
    for timestamp in timestamps:
        # region_source names what chose the region so the finding
        # data alone explains the measurement; matte_fallback marks
        # the degraded centre-box case that used to be log-only.
        region_source = "centreBox"
        matte_fallback = False
        if params.skin_region is not None:
            region = params.skin_region.as_tuple()
            region_source = "skinRegion"
        elif matte_path is not None:
            try:
                region = skin_region_from_matte(
                    matte_path, timestamp, source_metadata.width, source_metadata.height
                )
                region_source = "matte"
            except ValueError:
                # An empty or unreadable matte frame must not fail a
                # finished grade; measure the centre box instead, and
                # say so once rather than once per sample.
                if not matte_fallback_warned:
                    log_stderr(
                        "warning",
                        "Matte skin region unavailable; falling back to the centre box.",
                        operation="grade",
                    )
                    matte_fallback_warned = True
                region = CENTRE_SKIN_REGION
                matte_fallback = True
        else:
            region = CENTRE_SKIN_REGION
        region_data = {"x": region[0], "y": region[1], "width": region[2], "height": region[3]}
        crop = crop_pixels(region, output_metadata.width, output_metadata.height)
        stats = measure_region(graded_path, timestamp, crop, output_metadata.bit_depth)
        skin_luma = round(stats.yavg / 255.0, 4)
        if skin_luma < params.skin_luma_min or skin_luma > params.skin_luma_max:
            findings.append(
                Finding(
                    code=SKIN_LUMA_CODE,
                    severity=Severity.WARNING,
                    message=(
                        f"Skin luma {skin_luma:.2f} at {timestamp:.2f} s is outside the preset "
                        f"range {params.skin_luma_min:.2f} to {params.skin_luma_max:.2f}."
                    ),
                    hint=(
                        "Adjust the grade exposure, or set skinRegion to the face so the "
                        "measured area is skin."
                    ),
                    location=Location(file=str(graded_path), seconds=round(timestamp, 6)),
                    docs=f"docs/findings/{SKIN_LUMA_CODE}.md",
                    data={
                        "skinLuma": skin_luma,
                        "skinLumaMin": params.skin_luma_min,
                        "skinLumaMax": params.skin_luma_max,
                        "timestampSeconds": round(timestamp, 6),
                        "region": region_data,
                        "regionSource": region_source,
                        **({"matteFallback": True} if matte_fallback else {}),
                    },
                )
            )
    return findings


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
    findings = _skin_findings(params, tmp_path, metadata, matte_path)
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
