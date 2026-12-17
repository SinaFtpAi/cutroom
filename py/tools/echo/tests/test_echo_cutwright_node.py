"""Tests for the echo bridge tool used by the bridge contract tests."""

import io
import json
from pathlib import Path

import pytest
from echo.cutwright_node import EchoRequest, echo_handler, main

from cutwright_py.node import run
from cutwright_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse


def _request(tmp_path: Path) -> BridgeRequest:
    """Build one echo bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="echo",
        params={"text": "ab", "repeat": 3},
        inputs={},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def test_echo_handler_repeats_text_into_the_output_folder(tmp_path: Path) -> None:
    """Write the repeated text in tmp_dir and move it into out_dir.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    request = _request(tmp_path)

    result = echo_handler(EchoRequest(text="ab", repeat=3), request)

    output_path = Path(result.outputs["output"])
    assert output_path == tmp_path / "out" / "echo.txt"
    assert output_path.read_text(encoding="utf-8") == "ababab"
    assert not (tmp_path / "tmp" / "echo.txt").exists()
    assert result.findings == []


def test_run_echo_round_trips_one_request_to_one_response(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        capsys: Pytest fixture capturing the process output streams; the
            handler logs through the default stderr, as in production.
    """
    request = _request(tmp_path)
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("echo", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.tool_version == "0.1.0"
    assert response.outputs == {"output": str(tmp_path / "out" / "echo.txt")}
    assert (tmp_path / "out" / "echo.txt").read_text(encoding="utf-8") == "ababab"
    assert json.loads(capsys.readouterr().err) == {
        "level": "info",
        "msg": "Echo operation running.",
        "operation": "echo",
        "repeat": 3,
    }


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and one JSON error line.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    code = main([])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.out == ""
    assert json.loads(captured.err)["level"] == "error"


def test_main_with_extra_arguments_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse extra arguments with exit 2, like the missing-argument case.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main(["echo", "extra"]) == 2
    assert capsys.readouterr().out == ""


def test_main_with_one_operation_dispatches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Run the module entry point for the echo operation over stdio.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching process globals.
        capsys: Pytest fixture capturing the process output streams.
    """
    request = _request(tmp_path)
    monkeypatch.setattr("sys.stdin", io.StringIO(request.model_dump_json(by_alias=True)))

    code = main(["echo"])

    captured = capsys.readouterr()
    assert code == 0
    response = BridgeResponse.model_validate_json(captured.out)
    assert response.ok is True
    assert json.loads(captured.err)["msg"] == "Echo operation running."
