"""Tests for the Cutroom Python bridge node decorator and dispatcher."""

import io
import json
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, registered_nodes, run
from cutroom_py.protocol import BridgeRequest, BridgeResponse, Finding, Severity


class _StrictModel(BaseModel):
    """Base for test models that reject anything outside the frozen shape."""

    model_config = ConfigDict(strict=True, extra="forbid")


class _EchoParams(_StrictModel):
    """Test params model: one required text field."""

    text: str


class _EchoResult(_StrictModel):
    """Test result model: outputs plus findings, as the decorator expects."""

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


@node("test-ok", _EchoParams, _EchoResult, tool_version="3.2.1")
def _ok_handler(params: _EchoParams, request: BridgeRequest) -> _EchoResult:
    """Return one output named after the operation's output folder.

    Args:
        params: Validated params for the test operation.
        request: The full bridge request the handler ran under.

    Returns:
        A result with a single output path inside ``out_dir``.
    """
    return _EchoResult(outputs={"output": f"{request.out_dir}/done.txt"})


@node("test-error-finding", _EchoParams, _EchoResult, tool_version="3.2.1")
def _error_handler(params: _EchoParams, request: BridgeRequest) -> _EchoResult:
    """Return one error finding, as a tool refusing its input would.

    Args:
        params: Validated params for the test operation.
        request: The full bridge request the handler ran under.

    Returns:
        A result carrying one error finding and no outputs.
    """
    finding = Finding(
        code="CR-E2001",
        severity=Severity.ERROR,
        message="Test tool refused the input.",
        hint="Fix the test input.",
    )
    return _EchoResult(outputs={}, findings=[finding])


@node("test-raises", _EchoParams, _EchoResult, tool_version="3.2.1")
def _raising_handler(params: _EchoParams, request: BridgeRequest) -> _EchoResult:
    """Raise, as a crashing tool handler would.

    Args:
        params: Validated params for the test operation.
        request: The full bridge request the handler ran under.

    Raises:
        RuntimeError: Always, to exercise the dispatcher's error path.
    """
    raise RuntimeError("handler exploded")


@node("test-secret-finding", _EchoParams, _EchoResult, tool_version="3.2.1")
def _secret_finding_handler(params: _EchoParams, request: BridgeRequest) -> _EchoResult:
    """Return a finding carrying a credential in message and nested data.

    Args:
        params: Validated params for the test operation.
        request: The full bridge request the handler ran under.

    Returns:
        A result whose single finding echoes a secret-shaped value.
    """
    finding = Finding(
        code="CR-E2001",
        severity=Severity.ERROR,
        message="Upstream refused api_key=supersecretvalue.",
        hint="Fix the upstream key.",
        data={"nested": {"headers": ["Authorization: Bearer supersecretvalue"]}},
    )
    return _EchoResult(outputs={}, findings=[finding])


@node("test-secret-raises", _EchoParams, _EchoResult, tool_version="3.2.1")
def _secret_raising_handler(params: _EchoParams, request: BridgeRequest) -> _EchoResult:
    """Raise with a credential inside the exception text.

    Args:
        params: Validated params for the test operation.
        request: The full bridge request the handler ran under.

    Raises:
        RuntimeError: Always, carrying a secret-shaped value.
    """
    raise RuntimeError("upstream failed password=supersecretvalue")


def _request_payload(operation: str, params: dict[str, Any]) -> dict[str, Any]:
    """Build one bridge request payload for the dispatcher tests.

    Args:
        operation: Operation name to put in the envelope.
        params: Params to put in the envelope.

    Returns:
        A fresh request dictionary matching architecture section 6.
    """
    return {
        "protocol": 1,
        "operation": operation,
        "params": params,
        "inputs": {},
        "out_dir": "out",
        "tmp_dir": "tmp",
    }


def _dispatch(
    operation: str, payload: dict[str, Any] | str
) -> tuple[int, BridgeResponse | None, str]:
    """Run one dispatch over in-memory streams and parse the response.

    Args:
        operation: Operation argument handed to the dispatcher.
        payload: Request payload, or raw stdin text when a string.

    Returns:
        The exit code, the parsed response when one was written, and the
        raw stderr text for log assertions.
    """
    stdin = io.StringIO(payload if isinstance(payload, str) else json.dumps(payload))
    stdout = io.StringIO()
    stderr = io.StringIO()
    code = run(operation, stdin=stdin, stdout=stdout, stderr=stderr)
    text = stdout.getvalue()
    response = BridgeResponse.model_validate_json(text) if text.strip() else None
    return code, response, stderr.getvalue()


def test_decorator_registers_the_operation_and_returns_the_handler() -> None:
    """Register the operation and keep the plain function callable."""
    registered = registered_nodes()

    assert registered["test-ok"].request_model is _EchoParams
    assert registered["test-ok"].response_model is _EchoResult
    assert registered["test-ok"].tool_version == "3.2.1"
    assert registered["test-ok"].handler is _ok_handler


def test_run_success_writes_one_ok_response_and_exits_zero() -> None:
    """Dispatch a valid request to an ok response on stdout with exit 0."""
    code, response, stderr_text = _dispatch(
        "test-ok", _request_payload("test-ok", {"text": "hello"})
    )

    assert code == 0
    assert response is not None
    assert response.ok is True
    assert response.outputs == {"output": "out/done.txt"}
    assert response.findings == []
    assert response.tool_version == "3.2.1"
    assert stderr_text == ""


def test_run_error_finding_exits_one_with_the_finding_preserved() -> None:
    """Dispatch to a handler whose error finding yields exit 1 and ok false."""
    code, response, _stderr_text = _dispatch(
        "test-error-finding", _request_payload("test-error-finding", {"text": "hello"})
    )

    assert code == 1
    assert response is not None
    assert response.ok is False
    assert response.findings[0].code == "CR-E2001"
    assert response.findings[0].severity is Severity.ERROR


def test_run_handler_exception_becomes_an_error_response_and_a_log_line() -> None:
    """Turn a handler crash into one CR-E2001 response plus an error log line."""
    code, response, stderr_text = _dispatch(
        "test-raises", _request_payload("test-raises", {"text": "hello"})
    )

    assert code == 1
    assert response is not None
    assert response.ok is False
    assert response.findings[0].code == "CR-E2001"
    assert "handler exploded" in response.findings[0].message
    assert response.findings[0].data == {"error": "handler exploded"}
    log_record = json.loads(stderr_text)
    assert log_record["level"] == "error"
    assert log_record["operation"] == "test-raises"
    assert "handler exploded" in log_record["msg"]


def test_run_finding_secrets_are_redacted_at_the_boundary() -> None:
    """Scrub finding messages and nested data before they hit the wire."""
    code, response, stderr_text = _dispatch(
        "test-secret-finding", _request_payload("test-secret-finding", {"text": "hello"})
    )

    assert code == 1
    assert response is not None
    assert "supersecretvalue" not in response.model_dump_json()
    assert "supersecretvalue" not in stderr_text
    assert "[redacted]" in response.findings[0].message
    assert response.findings[0].data == {
        "nested": {"headers": ["Authorization: Bearer [redacted]"]}
    }


def test_run_exception_secrets_are_redacted_in_response_and_log() -> None:
    """Scrub exception text in the finding, its data and the log line."""
    code, response, stderr_text = _dispatch(
        "test-secret-raises", _request_payload("test-secret-raises", {"text": "hello"})
    )

    assert code == 1
    assert response is not None
    assert "supersecretvalue" not in response.model_dump_json()
    assert "supersecretvalue" not in stderr_text
    assert "[redacted]" in response.findings[0].message
    assert response.findings[0].data == {"error": "upstream failed password=[redacted]"}
    assert "[redacted]" in json.loads(stderr_text)["msg"]


def test_run_invalid_params_exit_one_with_validation_details() -> None:
    """Reject params that fail the operation model with exit 1."""
    code, response, _stderr_text = _dispatch(
        "test-ok", _request_payload("test-ok", {"text": 3})
    )

    assert code == 1
    assert response is not None
    assert response.ok is False
    assert response.findings[0].code == "CR-E2001"
    data = response.findings[0].data
    assert data is not None
    errors = data["errors"]
    assert errors[0]["loc"] == ["text"]
    assert errors[0]["type"] == "string_type"


def test_run_unknown_operation_exits_two_without_stdout() -> None:
    """Refuse an unregistered operation with exit 2 and only a log line."""
    code, response, stderr_text = _dispatch(
        "test-missing", _request_payload("test-missing", {"text": "hello"})
    )

    assert code == 2
    assert response is None
    log_record = json.loads(stderr_text)
    assert log_record["level"] == "error"
    assert "test-missing" in log_record["msg"]


def test_run_unreadable_request_exits_two_without_stdout() -> None:
    """Refuse stdin that is not one valid bridge request with exit 2."""
    code, response, stderr_text = _dispatch("test-ok", "not json\n")

    assert code == 2
    assert response is None
    assert json.loads(stderr_text)["level"] == "error"


def test_run_operation_mismatch_exits_two_without_stdout() -> None:
    """Refuse a request whose envelope operation differs from the argument."""
    code, response, stderr_text = _dispatch(
        "test-ok", _request_payload("test-other", {"text": "hello"})
    )

    assert code == 2
    assert response is None
    assert "test-other" in json.loads(stderr_text)["msg"]
