"""The reference bridge tool: ``fetch`` and ``measure`` operations (P7.12).

Run as ``python -m reference.cutroom_node fetch``, it reads one request
on stdin (architecture.md section 6), downloads one video with yt-dlp
into a staging folder under ``tmp_dir`` and moves the video, metadata,
thumbnail and a ``reference.json`` record into ``out_dir`` so the CLI can
land them in the workspace ``references/`` folder (never inside an edit).
Run as ``measure``, it measures cut timing, motion energy, audio onsets
and optional label alignment for the ``video`` input and writes
``report.json`` plus a Markdown beat sheet.

Finding codes (all registered in the core registry): ``CR-E2140`` when a
fetch fails, ``CR-E2141`` when a measure fails, and ``CR-E2110`` when the
measure operation has no video input.
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import json
import shutil
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Final, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from reference.fetch import (
    CommandRunner,
    ReferenceFetchError,
    fetch_reference,
)
from reference.measure import (
    ReferenceMeasureError,
    format_markdown,
    measure_reference,
)

__all__ = [
    "FETCH_CODE",
    "MEASURE_CODE",
    "MISSING_INPUT_CODE",
    "TOOL_VERSION",
    "FetchParams",
    "FetchResponse",
    "MeasureParams",
    "MeasureResponse",
    "fetch_handler",
    "fetch_to_request",
    "main",
    "measure_handler",
    "measure_to_request",
]

TOOL_VERSION: Final = "0.1.0"
"""Reference tool version reported in every bridge response."""

FETCH_CODE: Final = "CR-E2140"
"""Finding code when a reference fetch fails."""

MEASURE_CODE: Final = "CR-E2141"
"""Finding code when a reference measure fails."""

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a measure request without the declared ``video`` input."""

DEFAULT_MAX_HEIGHT: Final = 1080
"""Tallest video height a fetch accepts by default (the Studio helper's cap)."""


class FetchParams(BaseModel):
    """Params for the fetch operation.

    Attributes:
        url: The http or https reference link.
        name: Safe file stem, or None to derive it from the link. Wire: ``name``.
        playlist: Allow a playlist link to download every entry.
        max_height: Tallest video height to accept. Wire: ``maxHeight``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    url: str = Field(min_length=1)
    name: str | None = Field(default=None)
    playlist: bool = Field(default=False)
    max_height: int = Field(default=DEFAULT_MAX_HEIGHT, ge=1, alias="maxHeight")


class MeasureParams(BaseModel):
    """Params for the measure operation.

    Attributes:
        crop: Optional ``[x, y, width, height]`` motion region.
        scene_threshold: FFmpeg scene cut threshold. Wire: ``sceneThreshold``.
        onset_db: Audio RMS onset threshold in dBFS. Wire: ``onsetDb``.
        window_seconds: Label matching window. Wire: ``windowSeconds``.
        previews: Write one still per cut. Wire: ``previews``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    crop: list[int] | None = Field(default=None)
    scene_threshold: float = Field(default=0.3, ge=0, le=1, alias="sceneThreshold")
    onset_db: float = Field(default=-40.0, alias="onsetDb")
    window_seconds: float = Field(default=0.06, gt=0, alias="windowSeconds")
    previews: bool = Field(default=False)

    @model_validator(mode="after")
    def check_crop_shape(self) -> Self:
        """Require a crop to hold exactly x, y, width and height.

        Returns:
            The validated params, unchanged.
        """
        if self.crop is not None and len(self.crop) != 4:
            msg = "crop must hold exactly 4 values: x, y, width, height"
            raise ValueError(msg)
        return self


class FetchResponse(BaseModel):
    """Result of the fetch operation.

    Attributes:
        outputs: File paths under ``video``, ``metadata``, ``thumbnail``
            and ``record`` in the request out_dir. Empty when fetch failed.
        findings: Findings the operation produced; success has none.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


class MeasureResponse(BaseModel):
    """Result of the measure operation.

    Attributes:
        outputs: File paths under ``report`` and ``markdown`` (and
            ``previewsDir`` when previews were asked for) in the request
            out_dir. Empty when the measure failed.
        findings: Findings the operation produced; success has none.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _error_finding(code: str, message: str, hint: str) -> Finding:
    """Build one error finding for a request the handler refuses.

    Args:
        code: Registered finding code (the ``CR-E214x`` range).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def fetch_to_request(
    runner: CommandRunner | None,
    which: Callable[[str], str | None] | None,
    params: FetchParams,
    request: BridgeRequest,
) -> FetchResponse:
    """Download one reference into the request folders via a yt-dlp runner.

    The download lands in a staging folder under ``tmp_dir`` first; the
    video, metadata, thumbnail and record move into ``out_dir`` only when
    every file is written, so a failed fetch never leaves a partial
    reference under its final name.

    Args:
        runner: yt-dlp runner (a fake in tests); None uses the subprocess runner.
        which: yt-dlp lookup (a fake in tests); None uses ``shutil.which``.
        params: Validated fetch params.
        request: The full bridge request, for its output folders.

    Returns:
        A response with ``video``/``record`` (and ``metadata``/``thumbnail``
        when present) paths, or one ``CR-E2140`` finding and no outputs.
    """
    staging = Path(request.tmp_dir) / "fetch"
    try:
        reference = fetch_reference(
            params.url,
            staging,
            name=params.name,
            playlist=params.playlist,
            max_height=params.max_height,
            run=runner,
            which=which,
        )
    except ReferenceFetchError as error:
        return FetchResponse(
            outputs={},
            findings=[
                _error_finding(
                    FETCH_CODE,
                    f"Reference fetch failed: {error}",
                    "Check the link is an http or https page yt-dlp can read, "
                    "install yt-dlp if Doctor reports it missing, then run again.",
                )
            ],
        )
    record = {
        "url": reference.url,
        "name": reference.name,
        "video": Path(reference.video).name,
        "metadata": Path(reference.metadata).name if reference.metadata else None,
        "thumbnail": Path(reference.thumbnail).name if reference.thumbnail else None,
    }
    record_tmp = staging / "reference.json"
    record_tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    out_dir = Path(request.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    sources: dict[str, Path] = {"video": Path(reference.video), "record": record_tmp}
    if reference.metadata:
        sources["metadata"] = Path(reference.metadata)
    if reference.thumbnail:
        sources["thumbnail"] = Path(reference.thumbnail)
    outputs: dict[str, str] = {}
    for key, source in sources.items():
        destination = out_dir / source.name
        shutil.move(str(source), str(destination))
        outputs[key] = str(destination)
    log_stderr("info", "Reference fetch done.", operation="fetch", name=reference.name)
    return FetchResponse(outputs=outputs)


def measure_to_request(params: MeasureParams, request: BridgeRequest) -> MeasureResponse:
    """Measure one reference video and write its report and beat sheet.

    Args:
        params: Validated measure params.
        request: The full bridge request; its ``video`` input is the file
            to measure and its optional ``labels`` input holds manual labels.

    Returns:
        A response with ``report`` and ``markdown`` paths (plus
        ``previewsDir`` when previews were asked for), or one error
        finding (``CR-E2110`` or ``CR-E2141``) and no outputs.
    """
    video_value = request.inputs.get("video")
    if video_value is None:
        return MeasureResponse(
            outputs={},
            findings=[
                _error_finding(
                    MISSING_INPUT_CODE,
                    "The measure operation has no video input.",
                    "Pass the reference video file to cutroom reference measure <file>.",
                )
            ],
        )
    labels_value = request.inputs.get("labels")
    crop = tuple(params.crop) if params.crop is not None else None
    previews_tmp = Path(request.tmp_dir) / "previews" if params.previews else None
    try:
        report = measure_reference(
            Path(video_value),
            crop=crop,  # type: ignore[arg-type]
            scene_threshold=params.scene_threshold,
            onset_db=params.onset_db,
            labels_path=Path(labels_value) if labels_value else None,
            window_seconds=params.window_seconds,
            previews_dir=previews_tmp,
        )
    except (ReferenceMeasureError, OSError, ValueError) as error:
        return MeasureResponse(
            outputs={},
            findings=[
                _error_finding(
                    MEASURE_CODE,
                    f"Reference measure failed: {error}",
                    "Check the video file exists and ffmpeg can read it, then run again.",
                )
            ],
        )
    tmp_dir = Path(request.tmp_dir)
    out_dir = Path(request.out_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    report_tmp = tmp_dir / "report.json"
    markdown_tmp = tmp_dir / "beat_sheet.md"
    report_tmp.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    markdown_tmp.write_text(format_markdown(report), encoding="utf-8")
    outputs: dict[str, str] = {}
    for key, source in (("report", report_tmp), ("markdown", markdown_tmp)):
        destination = out_dir / source.name
        shutil.move(str(source), str(destination))
        outputs[key] = str(destination)
    if previews_tmp is not None:
        previews_out = out_dir / "previews"
        if previews_out.exists():
            shutil.rmtree(previews_out)
        shutil.move(str(previews_tmp), str(previews_out))
        outputs["previewsDir"] = str(previews_out)
    log_stderr(
        "info",
        "Reference measure done.",
        operation="measure",
        cuts=len(report["cuts"]),  # type: ignore[arg-type]
    )
    return MeasureResponse(outputs=outputs)


@node("fetch", FetchParams, FetchResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def fetch_handler(params: FetchParams, request: BridgeRequest) -> FetchResponse:
    """Fetch one reference video for the reference CLI.

    Args:
        params: Validated fetch params.
        request: The full bridge request, for its output folders.

    Returns:
        The fetch response: video, record and optional metadata/thumbnail
        paths on success, one ``CR-E2140`` finding on failure.
    """
    return fetch_to_request(None, None, params, request)


@node("measure", MeasureParams, MeasureResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def measure_handler(params: MeasureParams, request: BridgeRequest) -> MeasureResponse:
    """Measure one reference video for the reference CLI.

    Args:
        params: Validated measure params.
        request: The full bridge request, for its video input and folders.

    Returns:
        The measure response: report and beat-sheet paths on success, one
        error finding (``CR-E2110`` or ``CR-E2141``) on failure.
    """
    return measure_to_request(params, request)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m reference.cutroom_node <operation>``.

    Args:
        argv: Arguments without the program name. Defaults to ``sys.argv[1:]``.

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
