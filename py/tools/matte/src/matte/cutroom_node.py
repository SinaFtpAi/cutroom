"""The matte bridge tool: one ``head`` operation (head JSON from an alpha).

Run as ``python -m matte.cutroom_node head``, it reads one request on
stdin (architecture.md section 6), measures the head and shoulders of
the person in the ``alpha`` input frame by frame with
:mod:`matte.head`, writes ``head.json`` to ``tmp_dir``, moves it into
``out_dir``, and answers with the single JSON response. This is a CPU
tool (numpy over ffmpeg-decoded gray frames); it takes no GPU lock.
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Final

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from matte.config import DEFAULT_CONFIG, SettingsLoader
from matte.head import HeadTrack

__all__ = [
    "MISSING_INPUT_CODE",
    "TOOL_VERSION",
    "HeadRequest",
    "HeadResponse",
    "head_handler",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Matte tool version reported in every bridge response."""

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a request without the declared ``alpha`` input."""


class HeadRequest(BaseModel):
    """Params for the head operation. The head thresholds live in config."""

    model_config = ConfigDict(strict=True, extra="forbid")


class HeadResponse(BaseModel):
    """Result of the head operation.

    Attributes:
        outputs: File path under the key ``head``; the finished
            ``head.json`` inside the request's ``out_dir``. Empty when
            the operation failed before measuring.
        findings: Findings the operation produced; head tracking
            produces none on success, so this stays empty.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@node("head", HeadRequest, HeadResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def head_handler(params: HeadRequest, request: BridgeRequest) -> HeadResponse:
    """Measure ``head.json`` from the ``alpha`` input and move it to out_dir.

    The JSON is written to ``tmp_dir`` first and moved at the end, so a
    killed head run never leaves a half-written file in ``out_dir``.
    Thresholds come from the shipped ``config/matte.yaml``, the same
    values the matte CLI uses.

    Args:
        params: Validated head params (currently empty).
        request: The full bridge request, for the alpha input and the
            output folders.

    Returns:
        A response whose ``head`` path is the finished head JSON, or one
        error finding (and no outputs) when the alpha input is missing.
    """
    alpha_path_value = request.inputs.get("alpha")
    if alpha_path_value is None:
        return HeadResponse(
            outputs={},
            findings=[
                Finding(
                    code=MISSING_INPUT_CODE,
                    severity=Severity.ERROR,
                    message="The head operation has no alpha input.",
                    hint="Connect an alpha matte asset to the alpha input of the head node.",
                )
            ],
        )

    log_stderr("info", "Head operation running.", operation="head")
    settings = SettingsLoader(DEFAULT_CONFIG).load()
    document = HeadTrack(settings.head).measure_video(Path(alpha_path_value))
    tmp_path = Path(request.tmp_dir) / "head.json"
    out_path = Path(request.out_dir) / "head.json"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(HeadTrack.to_json(document) + "\n", encoding="utf-8")
    shutil.move(str(tmp_path), str(out_path))
    return HeadResponse(outputs={"head": str(out_path)})


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m matte.cutroom_node <operation>``.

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
