"""The voiceclean bridge tool: one ``clean`` operation.

Run as ``python -m voiceclean.cutroom_node clean``, it reads one
request on stdin (architecture.md section 6), runs the approved
DeepFilterNet + FFmpeg EQ chain of :mod:`voiceclean.pipeline` on
the ``audio`` input, writes the 48 kHz mono 32-bit float wav to
``tmp_dir``, moves it into ``out_dir``, and answers with the single
JSON response.

In a compiled plan the compiler wires this operation after
``cut-reel`` (task P8.11), so the ``audio`` input is the cut audio
after picks, never a raw take. The pipeline still accepts any audio
or video file, because the cut arrives as a video file.

The pipeline (and therefore torch and DeepFilterNet) is imported
lazily inside :func:`_run_pipeline`, so generating this tool's JSON
Schemas never loads model weights (task P2.09 lead note).
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Final

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, run  # type: ignore[import-untyped]
from cutroom_py.protocol import BridgeRequest, Finding, log_stderr  # type: ignore[import-untyped]

if TYPE_CHECKING:
    from collections.abc import Callable

    from voiceclean.denoise import ProgressCallback

__all__ = [
    "TOOL_VERSION",
    "CleanRequest",
    "CleanResponse",
    "clean_handler",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Voiceclean tool version reported in every bridge response."""


class CleanRequest(BaseModel):
    """Params for the clean operation.

    Attributes:
        loudnorm: Also normalize loudness to the config target, for
            the final mix only. Off by default, as in the CLI.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    loudnorm: bool = Field(default=False)


class CleanResponse(BaseModel):
    """Result of the clean operation.

    Attributes:
        outputs: File path under the key ``cleaned``; the finished
            ``clean.wav`` inside the request's ``out_dir``.
        findings: Findings the operation produced; a successful
            clean produces none, so this stays empty.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _run_pipeline(
    source: Path,
    output: Path,
    *,
    loudnorm: bool,
    progress: Callable[[int, int], None] | None,
) -> None:
    """Run the real cleanup chain on one file (the lazy ML boundary).

    Args:
        source: Any audio or video file FFmpeg can read.
        output: The wav to write in ``tmp_dir``.
        loudnorm: Also normalize loudness, on top of the config.
        progress: Called with (chunks done, chunks total), or None.
    """
    from voiceclean.config import DEFAULT_CONFIG, SettingsLoader
    from voiceclean.pipeline import VoiceCleanPipeline

    settings = SettingsLoader(DEFAULT_CONFIG).load()
    pipeline = VoiceCleanPipeline(settings)
    typed_progress: ProgressCallback | None = progress
    pipeline.run(source, output, loudnorm=loudnorm, progress=typed_progress)


@node("clean", CleanRequest, CleanResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def clean_handler(params: CleanRequest, request: BridgeRequest) -> CleanResponse:
    """Clean the ``audio`` input and report the finished wav path.

    The cleaned file is written to ``tmp_dir`` first and moved at
    the end, so a killed clean never leaves a half-written file in
    ``out_dir``. Chunk progress goes to stderr as JSON log lines.

    Args:
        params: Validated clean params.
        request: The full bridge request, for the audio input and
            the output folders.

    Returns:
        A response whose ``cleaned`` path is the finished wav.

    Raises:
        ValueError: When the request has no ``audio`` input.
    """
    audio_path_value = request.inputs.get("audio")
    if audio_path_value is None:
        msg = "clean operation needs an 'audio' input with the media path"
        raise ValueError(msg)

    def progress(done: int, total: int) -> None:
        """Log one finished DeepFilterNet chunk.

        Args:
            done: Chunks finished so far.
            total: Chunks in this clean.
        """
        log_stderr(
            "info",
            "DeepFilterNet chunk done.",
            operation="clean",
            chunks_done=done,
            chunks_total=total,
        )

    log_stderr("info", "Voice clean running.", operation="clean", loudnorm=params.loudnorm)
    source = Path(audio_path_value)
    tmp_path = Path(request.tmp_dir) / "clean.wav"
    out_path = Path(request.out_dir) / "clean.wav"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    _run_pipeline(source, tmp_path, loudnorm=params.loudnorm, progress=progress)
    shutil.move(str(tmp_path), str(out_path))
    return CleanResponse(outputs={"cleaned": str(out_path)})


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m voiceclean.cutroom_node <operation>``.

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
