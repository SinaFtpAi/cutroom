"""Tests for the bridge schema CLI that prints a tool's JSON Schemas."""

import importlib
import json
import sys
from pathlib import Path
from typing import Any, cast

import pytest

from cutwright_py import schema as schema_module
from cutwright_py.schema import load_operations, main, operation_schemas

# The echo workspace member is not installed in the root project
# environment (`uv --project py run ...` without `--all-packages`), so
# its sources go on sys.path for these in-process tests. The TS contract
# test instead runs the CLI inside the tool's own frozen project.
_ECHO_SRC = Path(__file__).resolve().parents[2] / "tools" / "echo" / "src"
if str(_ECHO_SRC) not in sys.path:
    sys.path.insert(0, str(_ECHO_SRC))


def test_load_operations_finds_the_echo_operation() -> None:
    """Import the echo tool and see its registered request/response models."""
    echo_node = cast(Any, importlib.import_module("echo.cutwright_node"))
    operations = load_operations("echo")

    assert operations["echo"].request_model is echo_node.EchoRequest
    assert operations["echo"].response_model is echo_node.EchoResponse


def test_operation_schemas_describe_echo_request_and_response() -> None:
    """Print JSON Schemas whose fields match the echo models."""
    document = operation_schemas("echo")

    assert document["tool"] == "echo"
    echo = document["operations"]["echo"]
    assert set(echo["request"]["properties"]) == {"text", "repeat"}
    assert echo["request"]["required"] == ["text"]
    assert set(echo["response"]["properties"]) == {"outputs", "findings"}


def test_load_operations_rejects_an_unknown_tool() -> None:
    """Fail loudly when the named tool package cannot be imported."""
    with pytest.raises(ModuleNotFoundError):
        load_operations("cutwright-no-such-tool")


def test_main_prints_one_json_document(capsys: pytest.CaptureFixture[str]) -> None:
    """Print the schema document as the single JSON object on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    code = main(["echo"])

    captured = capsys.readouterr()
    assert code == 0
    assert captured.err == ""
    document = json.loads(captured.out)
    assert document["tool"] == "echo"
    assert "echo" in document["operations"]


def test_main_unknown_tool_exits_two_with_a_json_error(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Report an unimportable tool on stderr and exit 2.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    code = main(["cutwright-no-such-tool"])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.out == ""
    assert json.loads(captured.err)["level"] == "error"


def test_main_without_a_tool_argument_is_a_usage_error() -> None:
    """Let argparse reject a missing tool argument with exit code 2."""
    with pytest.raises(SystemExit) as excinfo:
        main([])

    assert excinfo.value.code == 2
    assert schema_module.PROGRAM == "cutwright_py.schema"
