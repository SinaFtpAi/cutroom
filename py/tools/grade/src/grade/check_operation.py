"""The ``check`` bridge operation: the Studio grade_check port.

Split out of ``cutroom_node`` so each operation lives in its own
module (the one-operation-per-file shape the other bridge tools
keep). ``check`` compares preview and final regional luma at caller
timestamps, writes the grade_check JSON report, flags deltas over
the maximum as CR-W3402 and renders scope stills on request.
"""

import json
import shutil
from dataclasses import asdict
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.node import node  # type: ignore[import-untyped]
from cutroom_py.protocol import BridgeRequest, Finding, Location, Severity  # type: ignore[import-untyped]
from grade.findings import REGION_DELTA_CODE, TOOL_VERSION
from grade.probe import (
    crop_pixels,
    measure_region,
    metadata_report,
    probe_color,
    write_scope_still,
)

__all__ = [
    "REGION_DELTA_CODE",
    "CheckRegion",
    "CheckRequest",
    "CheckResponse",
    "check_handler",
]


class CheckRegion(BaseModel):
    """One named normalized region the check operation measures.

    Attributes:
        name: Region label spoken in findings and the report.
        x: Left edge as a frame fraction, 0..1.
        y: Top edge as a frame fraction, 0..1.
        width: Rectangle width as a frame fraction, 0..1.
        height: Rectangle height as a frame fraction, 0..1.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    name: str = Field(min_length=1)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    width: float = Field(gt=0, le=1)
    height: float = Field(gt=0, le=1)

    @model_validator(mode="after")
    def _inside_frame(self) -> "CheckRegion":
        """Keep the region inside the normalized frame."""
        if self.x + self.width > 1 or self.y + self.height > 1:
            msg = "region must lie within the frame (x + width and y + height at most 1)"
            raise ValueError(msg)
        return self

    def as_tuple(self) -> tuple[float, float, float, float]:
        """Return the region as an (x, y, width, height) tuple.

        Returns:
            The normalized rectangle.
        """
        return (self.x, self.y, self.width, self.height)


class CheckRequest(BaseModel):
    """Params for the check operation (the grade_check port).

    Attributes:
        timestamps_seconds: Frame times in seconds to measure.
            Serialized as ``timestampsSeconds``.
        regions: Named regions to compare; empty means the full
            frame, as grade_check defaulted.
        max_y_delta: Flag |final.YAVG - preview.YAVG| above this
            (8-bit luma levels). Serialized as ``maxYDelta``.
        scope_stills: Also render waveform/vectorscope still pairs.
            Serialized as ``scopeStills``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    timestamps_seconds: list[Annotated[float, Field(ge=0)]] = Field(
        min_length=1, alias="timestampsSeconds"
    )
    regions: list[CheckRegion] = Field(default_factory=list)
    max_y_delta: float = Field(default=12.0, ge=0, alias="maxYDelta")
    scope_stills: bool = Field(default=False, alias="scopeStills")


class CheckResponse(BaseModel):
    """Result of the check operation.

    Attributes:
        outputs: The ``report`` JSON path, plus ``previewScopeN``
            and ``finalScopeN`` PNG paths when scope stills ran.
        findings: CR-W3402 findings for every flagged region delta.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@node("check", CheckRequest, CheckResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def check_handler(params: CheckRequest, request: BridgeRequest) -> CheckResponse:
    """Compare preview and final regional luma (the grade_check port).

    Writes the grade_check JSON report shape to ``out_dir`` and
    flags every region whose luma moved by more than ``maxYDelta``
    with CR-W3402. Scope stills are rendered on request, one
    preview/final pair per timestamp.

    Args:
        params: Validated check params.
        request: The full bridge request, for inputs and folders.

    Returns:
        The report output (and scope stills when requested) plus
        any delta findings.

    Raises:
        ValueError: When a required input is missing.
    """
    preview_value = request.inputs.get("preview")
    if preview_value is None:
        msg = "check operation needs a 'preview' input with the media path"
        raise ValueError(msg)
    final_value = request.inputs.get("final")
    if final_value is None:
        msg = "check operation needs a 'final' input with the media path"
        raise ValueError(msg)
    preview_path = Path(preview_value)
    final_path = Path(final_value)
    preview_meta = probe_color(preview_path)
    final_meta = probe_color(final_path)
    regions = [(region.name, region.as_tuple()) for region in params.regions] or [
        ("full", (0.0, 0.0, 1.0, 1.0))
    ]
    tmp_dir = Path(request.tmp_dir)
    out_dir = Path(request.out_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    outputs: dict[str, str] = {}
    findings: list[Finding] = []
    flagged: list[dict[str, object]] = []
    checks: list[dict[str, object]] = []
    scope_pairs: list[dict[str, str]] = []
    # Stills render into tmp_dir and move into out_dir only after the
    # whole timestamp loop succeeds (architecture section 6), so a
    # failure on a later timestamp leaves no final-named PNGs behind.
    pending_still_moves: list[tuple[Path, Path]] = []
    for index, timestamp in enumerate(params.timestamps_seconds):
        region_results: list[dict[str, object]] = []
        for name, norm_rect in regions:
            preview_stats = measure_region(
                preview_path,
                timestamp,
                crop_pixels(norm_rect, preview_meta.width, preview_meta.height),
                preview_meta.bit_depth,
                video_stream_index=preview_meta.video_stream_index,
            )
            final_stats = measure_region(
                final_path,
                timestamp,
                crop_pixels(norm_rect, final_meta.width, final_meta.height),
                final_meta.bit_depth,
                video_stream_index=final_meta.video_stream_index,
            )
            y_delta = round(final_stats.yavg - preview_stats.yavg, 3)
            exceeded = abs(y_delta) > params.max_y_delta
            entry: dict[str, object] = {
                "region": name,
                "preview": asdict(preview_stats),
                "final": asdict(final_stats),
                "y_delta": y_delta,
                "flagged": exceeded,
            }
            region_results.append(entry)
            if exceeded:
                flagged.append({"timestamp": timestamp, **entry})
                findings.append(
                    Finding(
                        code=REGION_DELTA_CODE,
                        severity=Severity.WARNING,
                        message=(
                            f"Region {name} luma moved by {y_delta:+.2f} between preview "
                            f"and final at {timestamp:.2f} s, over the "
                            f"{params.max_y_delta:.2f} maximum."
                        ),
                        hint=(
                            "Check the grade on the flagged region, or raise maxYDelta "
                            "if the move is intended."
                        ),
                        location=Location(file=str(final_path), seconds=round(timestamp, 6)),
                        docs=f"docs/findings/{REGION_DELTA_CODE}.md",
                        data={
                            "timestampSeconds": timestamp,
                            "region": name,
                            "yDelta": y_delta,
                            "maxYDelta": params.max_y_delta,
                            "previewYavg": preview_stats.yavg,
                            "finalYavg": final_stats.yavg,
                        },
                    )
                )
        checks.append({"timestamp": timestamp, "regions": region_results})
        if params.scope_stills:
            # The sample index belongs in the filename (review
            # finding 8): duplicate timestamps must never collide on
            # one staged path and fail the publish move partway.
            tag = f"{timestamp:.3f}".replace(".", "_")
            preview_scope_tmp = tmp_dir / f"preview_s{index}_t{tag}_scope.png"
            final_scope_tmp = tmp_dir / f"final_s{index}_t{tag}_scope.png"
            preview_scope = out_dir / preview_scope_tmp.name
            final_scope = out_dir / final_scope_tmp.name
            write_scope_still(
                preview_path,
                timestamp,
                preview_scope_tmp,
                video_stream_index=preview_meta.video_stream_index,
            )
            write_scope_still(
                final_path,
                timestamp,
                final_scope_tmp,
                video_stream_index=final_meta.video_stream_index,
            )
            pending_still_moves.append((preview_scope_tmp, preview_scope))
            pending_still_moves.append((final_scope_tmp, final_scope))
            outputs[f"previewScope{index}"] = str(preview_scope)
            outputs[f"finalScope{index}"] = str(final_scope)
            scope_pairs.append(
                {
                    "timestamp": str(timestamp),
                    "preview": str(preview_scope),
                    "final": str(final_scope),
                }
            )
    report: dict[str, object] = {
        "preview": metadata_report(preview_meta, preview_path),
        "final": metadata_report(final_meta, final_path),
        "max_y_delta": params.max_y_delta,
        "checks": checks,
        "flagged": flagged,
        "scope_pairs": scope_pairs,
    }
    tmp_report = tmp_dir / "grade-check.json"
    out_report = out_dir / "grade-check.json"
    tmp_report.write_text(f"{json.dumps(report, indent=2)}\n", encoding="utf-8")
    # Every timestamp succeeded: publish the staged stills and report
    # as one result (architecture section 6). Verify every staged
    # file exists before the first move, so a missing still can never
    # leave a half-published set behind.
    staged_moves = [*pending_still_moves, (tmp_report, out_report)]
    missing_staged = [str(staged) for staged, _final in staged_moves if not staged.is_file()]
    if missing_staged:
        msg = f"staged check outputs missing before publish: {', '.join(missing_staged)}"
        raise ValueError(msg)
    for staged_path, final_path in staged_moves:
        shutil.move(str(staged_path), str(final_path))
    outputs["report"] = str(out_report)
    return CheckResponse(outputs=outputs, findings=findings)
