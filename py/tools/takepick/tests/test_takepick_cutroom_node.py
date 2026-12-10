"""Tests for the takepick ``score`` bridge operation (task P2.09)."""

import io
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError
from takepick.cutroom_node import (
    ScoreLineRequest,
    ScoreRequest,
    ScoreTakeRequest,
    main,
    score_handler,
)

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]

ZWNJ = "\u200c"


def _words_file(tmp_path: Path) -> Path:
    """Write a transcript JSON with two takes of line 1 and one of line 2.

    The first take of line 1 says the whole line cleanly. The second
    repeats its first word as a false start. Line 2 says a year in
    Persian digits, which normalization maps to ASCII for matching.

    Args:
        tmp_path: Pytest temp directory holding the transcript file.

    Returns:
        The transcript file path.
    """
    document: dict[str, Any] = {
        "segments": [
            {
                "words": [
                    {"text": "سلام", "start": 10.1, "end": 10.5},
                    {"text": "SQLite", "start": 10.6, "end": 11.0},
                    {"text": "سلام", "start": 12.1, "end": 12.4},
                    {"text": "سلام", "start": 12.5, "end": 12.8},
                    {"text": "sqlite", "start": 12.9, "end": 13.0},
                    {"text": "سال", "start": 20.1, "end": 20.3},
                    {"text": "۲۰۲۶", "start": 20.3, "end": 20.5},
                ]
            }
        ]
    }
    path = tmp_path / "words.json"
    path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
    return path


def _request(tmp_path: Path, words_path: Path | None) -> BridgeRequest:
    """Build one score bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        words_path: Transcript path, or None for a request with no inputs.

    Returns:
        A request asking to score three takes across two lines.
    """
    inputs = {"words": str(words_path)} if words_path is not None else {}
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="score",
        params={
            "lines": [
                {
                    "id": "1",
                    "script": "سلام SQLite",
                    "takes": [
                        {"start": 10.0, "end": 11.1},
                        {"start": 12.0, "end": 13.1},
                    ],
                },
                {
                    "id": "2",
                    "script": "سال 2026",
                    "takes": [{"start": 20.0, "end": 20.6}],
                },
                {"id": "3", "script": "خط بدون برداشت", "takes": []},
            ]
        },
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _params() -> ScoreRequest:
    """Build the validated score params matching :func:`_request`.

    Returns:
        Params with two scored lines and one line without takes.
    """
    return ScoreRequest(
        lines=[
            ScoreLineRequest(
                id="1",
                script="سلام SQLite",
                takes=[
                    ScoreTakeRequest(start=10.0, end=11.1),
                    ScoreTakeRequest(start=12.0, end=13.1),
                ],
            ),
            ScoreLineRequest(
                id="2",
                script="سال 2026",
                takes=[ScoreTakeRequest(start=20.0, end=20.6)],
            ),
            ScoreLineRequest(id="3", script="خط بدون برداشت", takes=[]),
        ]
    )


def _read_scores(path: Path) -> list[dict[str, Any]]:
    """Read the ``scores`` list from a score output file.

    Args:
        path: The finished ``scores.json`` file.

    Returns:
        The score rows as JSON objects.
    """
    document: Any = json.loads(path.read_text(encoding="utf-8"))
    assert isinstance(document, dict)
    rows: Any = document["scores"]
    assert isinstance(rows, list)
    return rows


def test_score_handler_scores_clean_and_false_start_takes(tmp_path: Path) -> None:
    """Score every take with the Ghost rules and move scores.json into out_dir.

    Args:
        tmp_path: Pytest temp directory for the inputs and folders.
    """
    request = _request(tmp_path, _words_file(tmp_path))

    result = score_handler(_params(), request)

    output_path = Path(result.outputs["scores"])
    assert output_path == tmp_path / "out" / "scores.json"
    assert not (tmp_path / "tmp" / "scores.json").exists()
    assert result.findings == []
    rows = _read_scores(output_path)
    assert [row["lineId"] for row in rows] == ["1", "1", "2"]
    assert [row["takeNumber"] for row in rows] == [1, 2, 1]
    clean, false_start, digits = rows
    assert clean["score"] == 1.0
    assert clean["coverage"] == 1.0
    assert clean["repeatedPrefixWords"] == 0
    assert clean["reasons"] == []
    assert false_start["repeatedPrefixWords"] == 1
    assert false_start["score"] < clean["score"]
    assert any("repeats" in reason for reason in false_start["reasons"])
    # Persian digits in the transcript match ASCII digits in the script.
    assert digits["coverage"] == 1.0


def test_score_handler_without_the_words_input_raises(tmp_path: Path) -> None:
    """A request without the words input is a clear handler error.

    Args:
        tmp_path: Pytest temp directory for the folders.
    """
    request = _request(tmp_path, None)

    with pytest.raises(ValueError, match="words"):
        score_handler(_params(), request)


def test_take_end_must_follow_its_start() -> None:
    """A take whose end is not after its start fails params validation."""
    with pytest.raises(ValidationError, match="after its start"):
        ScoreTakeRequest(start=10.0, end=10.0)


def test_score_request_needs_at_least_one_line() -> None:
    """Scoring zero lines is a validation error, not an empty output file."""
    with pytest.raises(ValidationError):
        ScoreRequest(lines=[])


def test_run_score_round_trips_one_request_to_one_response(tmp_path: Path) -> None:
    """Dispatching one stdin request writes one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the inputs and folders.
    """
    request = _request(tmp_path, _words_file(tmp_path))
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("score", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"scores": str(tmp_path / "out" / "scores.json")}
    assert len(_read_scores(tmp_path / "out" / "scores.json")) == 3


def test_run_score_without_words_fails_with_one_error_finding(tmp_path: Path) -> None:
    """A request with no words input returns exit 1 and a CR-E2001 finding.

    Args:
        tmp_path: Pytest temp directory for the folders.
    """
    request = _request(tmp_path, None)
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("score", stdin=stdin, stdout=stdout)

    assert code == 1
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is False
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == ["CR-E2001"]


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and nothing on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main([]) == 2
    assert capsys.readouterr().out == ""


def test_main_with_extra_arguments_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse extra arguments with exit 2 and nothing on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main(["score", "extra"]) == 2
    assert capsys.readouterr().out == ""
