"""The headtrack bridge tool: one ``track`` operation (head JSON from video).

Run as ``python -m headtrack.cutroom_node track``, it reads one request on
stdin (architecture.md section 6), tracks the face on the 480p proxy, writes
``head.json`` to ``tmp_dir``, moves it into ``out_dir``, and answers with the
single JSON response. This is a CPU tool: MediaPipe runs float32 on CPU and
takes no GPU lock.
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path
from typing import Final

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from headtrack.detect import MediaPipeFaceDetector
from headtrack.track import (
    DEFAULT_SAMPLE_EVERY,
    DEFAULT_SMOOTHING_WINDOW,
    track_video,
)
from headtrack.video import DEFAULT_PROXY_HEIGHT

__all__ = [
    "MISSING_INPUT_CODE",
    "TOOL_VERSION",
    "TrackRequest",
    "TrackResponse",
    "main",
    "track_handler",
]

TOOL_VERSION: Final = "0.1.0"
"""Headtrack tool version reported in every bridge response."""

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a request without the declared ``video`` input."""

HEAD_FILE_NAME: Final = "head.json"
"""Name of the head JSON file written into ``out_dir``."""


class TrackRequest(BaseModel):
    """Params for the track operation; thresholds live in this model.

    Attributes:
        sample_every: Run the detector every this many frames.
        smoothing_window: Odd moving-average window, in frames.
        proxy_height: Height the video is decoded at for the detector.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    sample_every: int = Field(default=DEFAULT_SAMPLE_EVERY, ge=1, le=10)
    smoothing_window: int = Field(default=DEFAULT_SMOOTHING_WINDOW, ge=1, le=15)
    proxy_height: int = Field(default=DEFAULT_PROXY_HEIGHT, ge=240, le=1080)


class TrackResponse(BaseModel):
    """Result of the track operation.

    Attributes:
        outputs: File path under the key ``head``; the finished
            ``head.json`` inside the request's ``out_dir``.
        findings: Findings the operation produced.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@node("track", TrackRequest, TrackResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def track_handler(params: TrackRequest, request: BridgeRequest) -> TrackResponse:
    """Track ``head.json`` from the ``video`` input and move it to out_dir.

    The JSON is written to ``tmp_dir`` first and moved at the end, so a
    killed track run never leaves a half-written file in ``out_dir``.

    Args:
        params: Validated track params.
        request: The full bridge request, for the video input and folders.

    Returns:
        A response whose ``head`` path is the finished head JSON, or one
        error finding (and no outputs) when the video input is missing.
    """
    video_path_value = request.inputs.get("video")
    if video_path_value is None:
        return TrackResponse(
            outputs={},
            findings=[
                Finding(
                    code=MISSING_INPUT_CODE,
                    severity=Severity.ERROR,
                    message="The track operation has no video input.",
                    hint="Connect a video or proxy asset to the video port of the head-track node.",
                )
            ],
        )
    log_stderr("info", "Head track running.", operation="track", engine="mediapipe-face")
    detector = MediaPipeFaceDetector()
    try:
        document = track_video(
            Path(video_path_value),
            detector,
            params.sample_every,
            params.smoothing_window,
            params.proxy_height,
        )
    finally:
        detector.close()
    tmp_path = Path(request.tmp_dir) / HEAD_FILE_NAME
    out_path = Path(request.out_dir) / HEAD_FILE_NAME
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(json.dumps(document, separators=(",", ":")) + "\n", encoding="utf-8")
    shutil.move(str(tmp_path), str(out_path))
    return TrackResponse(outputs={"head": str(out_path)})


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m headtrack.cutroom_node <operation>``.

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
