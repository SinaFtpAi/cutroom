"""Skin-luma measurement for the grade operation (task P4.05).

Split out of ``cutroom_node.py`` (review P4.05 finding 10): this
module owns deciding where skin is measured (explicit param, matte
head box, or centre box), measuring it on the graded output, and
flagging out-of-range samples as CR-W3401 with the region source
stamped into the finding data.
"""

from pathlib import Path
from typing import Final

from cutroom_py.protocol import Finding, Location, Severity, log_stderr  # type: ignore[import-untyped]
from grade.findings import SKIN_LUMA_CODE
from grade.grade_models import GradeRequest
from grade.probe import (
    ColorMetadata,
    crop_pixels,
    measure_region,
    probe_color,
    skin_region_from_matte,
    video_frame_timestamps,
)

__all__ = [
    "CENTRE_SKIN_REGION",
    "SKIN_SAMPLE_FRACTIONS",
    "skin_findings",
]

CENTRE_SKIN_REGION: Final = (0.35, 0.15, 0.30, 0.30)
"""Fallback skin region when no param or matte names one: the
centred upper-middle crop the color-grade skill uses for skin."""

SKIN_SAMPLE_FRACTIONS: Final = (0.1, 0.5, 0.9)
"""Skin sample points as duration fractions, spread over the grade."""


def skin_findings(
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
    # Actual video-frame times (review finding 7): container-length
    # fractions land past the last frame of a one-frame clip riding a
    # long audio track and fail the whole grade. The same exact
    # timestamps drive the matte read below, so both measure one frame.
    timestamps = video_frame_timestamps(graded_path, SKIN_SAMPLE_FRACTIONS)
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
        stats = measure_region(
            graded_path,
            timestamp,
            crop,
            output_metadata.bit_depth,
            video_stream_index=output_metadata.video_stream_index,
        )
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
