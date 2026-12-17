"""The echo bridge tool: one operation that repeats text into a file.

This tiny tool exists so the bridge runner and the contract tests have
a real Python node to round-trip (task P2.06). It follows the frozen
protocol of architecture.md section 6: run as
``python -m echo.cutwright_node echo``, it reads one request on stdin,
writes ``params.text`` repeated ``params.repeat`` times to
``tmp_dir/echo.txt``, moves the finished file into ``out_dir``, and
answers with the single JSON response on stdout.
"""

import shutil
import sys
from pathlib import Path
from typing import Final

from pydantic import BaseModel, ConfigDict, Field

from cutwright_py.node import node, run
from cutwright_py.protocol import BridgeRequest, Finding, log_stderr

__all__ = [
    "TOOL_VERSION",
    "EchoRequest",
    "EchoResponse",
    "echo_handler",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Echo tool version reported in every bridge response."""


class EchoRequest(BaseModel):
    """Params for the echo operation.

    Attributes:
        text: Text to repeat into the output file. Must be non-empty,
            so an empty echo is a validation error, not an empty file.
        repeat: How many times to repeat ``text``. Defaults to 1.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    text: str = Field(min_length=1)
    repeat: int = Field(default=1, ge=1)


class EchoResponse(BaseModel):
    """Result of the echo operation.

    Attributes:
        outputs: File path under the key ``output``; the finished
            ``echo.txt`` inside the request's ``out_dir``.
        findings: Findings the operation produced; echo produces none
            on success, so this stays empty unless echo grows checks.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@node("echo", EchoRequest, EchoResponse, tool_version=TOOL_VERSION)
def echo_handler(params: EchoRequest, request: BridgeRequest) -> EchoResponse:
    """Repeat ``params.text`` into ``out_dir/echo.txt`` and report its path.

    The text is written to ``tmp_dir`` first and moved at the end, so a
    killed echo run never leaves a half-written file in ``out_dir``.

    Args:
        params: Validated echo params.
        request: The full bridge request, for its output folders.

    Returns:
        A response whose ``output`` path is the finished file.
    """
    log_stderr("info", "Echo operation running.", operation="echo", repeat=params.repeat)
    tmp_path = Path(request.tmp_dir) / "echo.txt"
    out_path = Path(request.out_dir) / "echo.txt"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(params.text * params.repeat, encoding="utf-8")
    shutil.move(str(tmp_path), str(out_path))
    return EchoResponse(outputs={"output": str(out_path)})


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m echo.cutwright_node <operation>``.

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
