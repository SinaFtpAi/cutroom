"""The takepick bridge tool: one ``score`` operation over timed words.

Run as ``python -m takepick.cutroom_node score``, it reads one request
on stdin (architecture.md section 6), scores every candidate take
against its script line with the Persian-safe Ghost rules of
:mod:`takepick.ghost`, writes ``scores.json`` to ``tmp_dir``, moves
it into ``out_dir``, and answers with the single JSON response.

The request ``words`` input is a transcript or aligned-words JSON
file (the same shape the takepick CLI reads). The candidate takes
arrive as params, so the match-takes node (task P4.01) can supply
lines and ranges without staging a takes.yaml file.
"""

import json
import shutil
import sys
from pathlib import Path
from typing import Final, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.node import node, run  # type: ignore[import-untyped]
from cutroom_py.protocol import BridgeRequest, Finding, log_stderr  # type: ignore[import-untyped]
from takepick.ghost import score_take
from takepick.manifest import TranscriptWords

__all__ = [
    "TOOL_VERSION",
    "ScoreLineRequest",
    "ScoreRequest",
    "ScoreResponse",
    "ScoreTakeRequest",
    "main",
    "score_handler",
]

TOOL_VERSION: Final = "0.1.0"
"""Takepick tool version reported in every bridge response."""


class ScoreTakeRequest(BaseModel):
    """One candidate take range to score, in source seconds.

    Attributes:
        start: Range start in camera seconds.
        end: Range end in camera seconds; must follow ``start``.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    start: float = Field(ge=0)
    end: float = Field(gt=0)

    @model_validator(mode="after")
    def check_end_after_start(self) -> Self:
        """Require the range to have a positive length.

        Returns:
            The validated request, unchanged.

        Raises:
            ValueError: When ``end`` is not after ``start``.
        """
        if self.end <= self.start:
            msg = "take end must be after its start"
            raise ValueError(msg)
        return self


class ScoreLineRequest(BaseModel):
    """One script line and the candidate takes found for it.

    Attributes:
        id: Line id, as in the takes file.
        script: The line as written.
        takes: Candidate take ranges, in file order. May be empty.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    id: str = Field(min_length=1)
    script: str = Field(min_length=1)
    takes: list[ScoreTakeRequest] = Field(default_factory=list)


class ScoreRequest(BaseModel):
    """Params for the score operation.

    Attributes:
        lines: Script lines to score, in reading order.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    lines: list[ScoreLineRequest] = Field(min_length=1)


class ScoreResponse(BaseModel):
    """Result of the score operation.

    Attributes:
        outputs: File path under the key ``scores``; the finished
            ``scores.json`` inside the request's ``out_dir``.
        findings: Findings the operation produced; scoring produces
            none on success, so this stays empty.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@node("score", ScoreRequest, ScoreResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def score_handler(params: ScoreRequest, request: BridgeRequest) -> ScoreResponse:
    """Score every candidate take against its line and write scores.json.

    The words are read with the same transcript reader the takepick
    CLI uses, and each take is scored with :func:`takepick.ghost.score_take`
    (coverage, false starts and lead/tail silence), so the bridge and
    the CLI always agree. Lines without takes produce no rows.

    Args:
        params: Validated score params, naming lines and takes.
        request: The full bridge request, for the words input and
            the output folders.

    Returns:
        A response whose ``scores`` path is the finished scores file.

    Raises:
        ValueError: When the request has no ``words`` input, or two
            lines share an id.
    """
    words_path_value = request.inputs.get("words")
    if words_path_value is None:
        msg = "score operation needs a 'words' input with the transcript JSON path"
        raise ValueError(msg)
    seen_line_ids: set[str] = set()
    for line in params.lines:
        if line.id in seen_line_ids:
            msg = f"duplicate line id in score params: {line.id}"
            raise ValueError(msg)
        seen_line_ids.add(line.id)

    log_stderr(
        "info",
        "Take scoring running.",
        operation="score",
        lines=len(params.lines),
    )
    words = TranscriptWords.from_file(Path(words_path_value))
    rows: list[dict[str, object]] = []
    for line in params.lines:
        for number, take in enumerate(line.takes, start=1):
            excerpt = words.excerpt(take.start, take.end)
            spans = tuple(
                (word.start, word.end) for word in words.within(take.start, take.end)
            )
            result = score_take(line.script, excerpt, spans, take.start, take.end)
            rows.append(
                {
                    "lineId": line.id,
                    "takeNumber": number,
                    "start": take.start,
                    "end": take.end,
                    "score": result.score,
                    "coverage": result.coverage,
                    "silenceScore": result.silence_score,
                    "repeatedPrefixWords": result.repeated_prefix_words,
                    "reasons": list(result.reasons),
                }
            )

    tmp_path = Path(request.tmp_dir) / "scores.json"
    out_path = Path(request.out_dir) / "scores.json"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(
        json.dumps({"scores": rows}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    shutil.move(str(tmp_path), str(out_path))
    return ScoreResponse(outputs={"scores": str(out_path)})


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m takepick.cutroom_node <operation>``.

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
