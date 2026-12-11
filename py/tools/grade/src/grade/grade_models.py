"""Bridge request/response models for the grade operation (task P4.05).

Split out of ``cutroom_node.py`` (review P4.05 finding 10) so the
dispatch file stays within the size guideline. The models are the
wire contract the bridge contract test compares against the TS
node's zod schema, so their field names, aliases and defaults must
stay in step with ``packages/nodes/src/grade.ts``.
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.protocol import Finding  # type: ignore[import-untyped]

__all__ = [
    "GradeRequest",
    "GradeResponse",
    "SkinRegionRequest",
]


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
            Serialized as ``skinLumaMin``. The 0.15 default floor is
            calibrated on reel 11's shipped shaded-terrace face
            (measured 0.21 to 0.27; pending proposal R-13), not invented: the
            0.35 it replaced flagged every key frame of that reel.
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
    skin_luma_min: float = Field(default=0.15, ge=0, le=1, alias="skinLumaMin")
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
