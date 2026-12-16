"""The clips bridge tool: one ``find`` operation (candidates from words).

Run as ``python -m clips.cutroom_node find``, it reads one request on
stdin (architecture.md section 6), reads the aligned transcript asset
(and the optional face-track asset) the request names, writes the
candidate manifest to ``tmp_dir``, moves it into ``out_dir``, and
answers with the single JSON response. The finder is pure text work
over word timings, so the tool decodes no media and takes no locks
(constitution C9): one 10-minute transcript is scored in a fraction
of a second on CPU.

Finding codes (all registered in the core registry): ``CR-E2110``
when the request carries no ``transcript`` input, ``CR-E4307`` when
the duration window parameters are invalid, and ``CR-E2001`` when an
input file cannot be read or parsed as its declared JSON shape.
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

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from pydantic import BaseModel, ConfigDict, Field

from clips.find import (
    DEFAULT_FPS,
    DEFAULT_MAX_DURATION,
    DEFAULT_MIN_DURATION,
    DEFAULT_MIN_SCORE,
    DEFAULT_TOP_N,
    TOOL_VERSION,
    ClipFindSettings,
    find_clips,
)

__all__ = [
    "CLIPS_FILE_NAME",
    "INVALID_INPUT_CODE",
    "MISSING_INPUT_CODE",
    "PARAMS_INVALID_CODE",
    "TOOL_VERSION",
    "ClipsRequest",
    "ClipsResponse",
    "clips_handler",
    "main",
]

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a request without the declared ``transcript`` input."""

INVALID_INPUT_CODE: Final = "CR-E2001"
"""Finding code for an input file that cannot be read or parsed."""

PARAMS_INVALID_CODE: Final = "CR-E4307"
"""Finding code for parameters the finder refuses, such as an inverted window."""

CLIPS_FILE_NAME: Final = "clips.json"
"""Name of the candidate manifest written into ``out_dir``."""


class ClipsRequest(BaseModel):
    """Params for the find operation; the length window lives here.

    Attributes:
        min_duration_seconds: Shortest clip length in seconds.
        max_duration_seconds: Longest clip length in seconds; must
            exceed ``min_duration_seconds`` or the handler refuses
            with ``CR-E4307`` before any search runs.
        top_n: Maximum number of non-overlapping candidates.
        min_score: Minimum rubric score (0 to 1) for acceptance.
        fps: Frame rate used to derive candidate frame bounds; the
            node sends its timeline rate so the bounds land on the
            edit's own frames.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    min_duration_seconds: float = Field(
        default=DEFAULT_MIN_DURATION, gt=0, alias="minDurationSeconds"
    )
    max_duration_seconds: float = Field(
        default=DEFAULT_MAX_DURATION, gt=0, alias="maxDurationSeconds"
    )
    top_n: int = Field(default=DEFAULT_TOP_N, ge=1, le=100, alias="topN")
    min_score: float = Field(default=DEFAULT_MIN_SCORE, ge=0, le=1, alias="minScore")
    fps: float = Field(default=DEFAULT_FPS, gt=0, alias="fps")


class ClipsResponse(BaseModel):
    """Result of the find operation.

    Attributes:
        outputs: File path under the key ``candidates``; the finished
            ``clips.json`` inside the request's ``out_dir``.
        findings: Findings the operation produced.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _refusal(code: str, message: str, hint: str) -> ClipsResponse:
    """Build the one-finding, no-outputs refusal response.

    Args:
        code: Registered finding code for the refusal.
        message: One sentence saying what went wrong.
        hint: One sentence saying what to do about it.

    Returns:
        A response with no outputs and the single error finding.
    """
    return ClipsResponse(
        outputs={},
        findings=[Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)],
    )


def _read_json_object(path: Path, label: str) -> dict[str, object]:
    """Read one JSON input file as an object.

    Args:
        path: The input file the request wired for this label.
        label: Human-readable input name for the refusal message.

    Returns:
        The parsed JSON object.

    Raises:
        ValueError: When the file cannot be read or is not JSON; the
            message names the label and file.
        TypeError: When the file holds JSON that is not an object.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as error:
        message = f"Could not read the {label} input file {path}: {error}"
        raise ValueError(message) from error
    try:
        parsed: object = json.loads(text)
    except json.JSONDecodeError as error:
        message = f"The {label} input file {path} is not valid JSON: {error}"
        raise ValueError(message) from error
    if not isinstance(parsed, dict):
        message = f"The {label} input file {path} must contain a JSON object."
        raise TypeError(message)
    return parsed


@node("find", ClipsRequest, ClipsResponse, tool_version=TOOL_VERSION)
def clips_handler(params: ClipsRequest, request: BridgeRequest) -> ClipsResponse:
    """Find clip candidates in the ``transcript`` input and move the manifest out.

    The manifest is written to ``tmp_dir`` first and moved at the end,
    so a killed find run never leaves a half-written file in
    ``out_dir``. An inverted duration window refuses as ``CR-E4307``
    before any file is read; a missing transcript input refuses as
    ``CR-E2110``; an unreadable or malformed input file refuses as
    ``CR-E2001`` with the file named.

    Args:
        params: Validated find params.
        request: The full bridge request, for the transcript and
            optional face-track inputs and the out/tmp folders.

    Returns:
        A response whose ``candidates`` path is the finished
        manifest, or one error finding (and no outputs) on refusal.
    """
    # Validate the window before touching any file: an inverted window
    # is a params error the user can fix without knowing whether the
    # transcript asset happened to be readable on this run.
    if params.min_duration_seconds >= params.max_duration_seconds:
        return _refusal(
            PARAMS_INVALID_CODE,
            (
                f"minDurationSeconds ({params.min_duration_seconds}s) must be below "
                f"maxDurationSeconds ({params.max_duration_seconds}s)."
            ),
            "Set minDurationSeconds below maxDurationSeconds in the clips node params.",
        )

    transcript_path_value = request.inputs.get("transcript")
    if transcript_path_value is None:
        return _refusal(
            MISSING_INPUT_CODE,
            "The find operation has no transcript input.",
            "Connect an aligned transcript asset to the transcript port of the clips node.",
        )

    try:
        transcript = _read_json_object(Path(transcript_path_value), "transcript")
        face_track: dict[str, object] | None = None
        face_track_path_value = request.inputs.get("faceTrack")
        if face_track_path_value is not None:
            face_track = _read_json_object(Path(face_track_path_value), "faceTrack")
    except (TypeError, ValueError) as error:
        return _refusal(
            INVALID_INPUT_CODE,
            str(error),
            "Re-run the align node so the transcript is written again, or fix the input file.",
        )

    try:
        manifest = find_clips(
            transcript,
            face_track,
            ClipFindSettings(
                min_duration=params.min_duration_seconds,
                max_duration=params.max_duration_seconds,
                top_n=params.top_n,
                min_score=params.min_score,
                fps=params.fps,
            ),
        )
    except (TypeError, ValueError) as error:
        # The transcript shape is wrong (no segments, a word without
        # numeric times): name it as the input refusal it is, with the
        # finder's own reason in the message.
        return _refusal(
            INVALID_INPUT_CODE,
            f"The transcript input could not be searched: {error}",
            "Re-run the align node so the transcript is written again, or fix the input file.",
        )

    candidates_value = manifest["candidates"]
    candidate_count = len(candidates_value) if isinstance(candidates_value, list) else 0
    log_stderr(
        "info",
        f"Clip find produced {candidate_count} candidates.",
        operation="find",
        engine="clips",
    )
    tmp_path = Path(request.tmp_dir) / CLIPS_FILE_NAME
    out_path = Path(request.out_dir) / CLIPS_FILE_NAME
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(
        json.dumps(manifest, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    shutil.move(str(tmp_path), str(out_path))
    return ClipsResponse(outputs={"candidates": str(out_path)})


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m clips.cutroom_node <operation>``.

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
