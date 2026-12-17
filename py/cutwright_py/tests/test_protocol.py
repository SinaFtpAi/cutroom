"""Tests for the Cutwright Python bridge protocol models and helpers."""

import io
import json
from typing import Any

import pytest
from pydantic import ValidationError

from cutwright_py.protocol import (
    PROTOCOL_VERSION,
    BridgeRequest,
    BridgeResponse,
    Finding,
    Location,
    Severity,
    log_stderr,
    read_request,
    write_response,
)


def _request_payload() -> dict[str, Any]:
    """Return a fresh request payload matching architecture.md section 6.

    Returns:
        A new request dictionary that tests may mutate freely.
    """
    return {
        "protocol": 1,
        "operation": "echo",
        "params": {"text": "hello", "count": 2},
        "inputs": {"source": "in/source.wav"},
        "out_dir": "out",
        "tmp_dir": "tmp",
    }


def _response_payload() -> dict[str, Any]:
    """Return a fresh response payload matching architecture.md section 6.

    Returns:
        A new response dictionary that tests may mutate freely.
    """
    return {
        "protocol": 1,
        "ok": False,
        "outputs": {"timeline": "out/timeline.otio"},
        "findings": [
            {
                "code": "CR-E1203",
                "severity": "error",
                "message": "Cue references an unknown segment.",
                "hint": "Change cues[3].at.segment to a segment id in edit.yaml.",
                "location": {
                    "file": "edit.yaml",
                    "line": 42,
                    "column": 7,
                    "keyPath": "cues[3].at.segment",
                    "frame": 900,
                    "seconds": 30.0,
                    "node": "cues",
                    "selector": "#title",
                },
                "docs": "docs/findings/CR-E1203.md",
                "data": {"segment": "L99"},
            }
        ],
        "tool_version": "0.1.0",
    }


def test_request_round_trip_matches_architecture_example() -> None:
    """Parse the section 6 request example and serialize it back unchanged."""
    payload = _request_payload()

    request = BridgeRequest.model_validate(payload)

    assert request.operation == "echo"
    assert request.params == {"text": "hello", "count": 2}
    assert request.inputs == {"source": "in/source.wav"}
    assert request.out_dir == "out"
    assert request.tmp_dir == "tmp"
    assert json.loads(request.model_dump_json(by_alias=True)) == payload
    assert BridgeRequest.model_validate_json(request.model_dump_json(by_alias=True)) == request


def test_response_round_trip_preserves_finding_location() -> None:
    """Parse the section 6 response example and serialize it back unchanged."""
    payload = _response_payload()

    response = BridgeResponse.model_validate_json(json.dumps(payload))

    assert response.ok is False
    assert response.outputs == {"timeline": "out/timeline.otio"}
    assert response.tool_version == "0.1.0"
    finding = response.findings[0]
    assert finding.code == "CR-E1203"
    assert finding.severity is Severity.ERROR
    assert finding.severity.value == "error"
    assert finding.docs == "docs/findings/CR-E1203.md"
    assert finding.data == {"segment": "L99"}
    location = finding.location
    assert location is not None
    assert location.file == "edit.yaml"
    assert location.line == 42
    assert location.column == 7
    assert location.key_path == "cues[3].at.segment"
    assert location.frame == 900
    assert location.seconds == 30.0
    assert location.node == "cues"
    assert location.selector == "#title"
    dumped_by_alias = response.model_dump_json(by_alias=True)
    assert json.loads(dumped_by_alias) == payload
    assert '"keyPath"' in dumped_by_alias
    assert "key_path" not in dumped_by_alias
    assert BridgeResponse.model_validate_json(dumped_by_alias) == response


def test_severity_values_match_architecture() -> None:
    """List the severity values in the order architecture.md section 4 defines."""
    assert [severity.value for severity in Severity] == ["error", "warning", "info"]


def test_finding_without_optional_fields_round_trips() -> None:
    """Round-trip a finding that omits location, docs and data."""
    finding = Finding(
        code="CR-I0001",
        severity=Severity.INFO,
        message="Tool finished.",
        hint="No action needed.",
    )

    assert finding.location is None
    assert finding.docs is None
    assert finding.data is None
    assert Finding.model_validate_json(finding.model_dump_json(by_alias=True)) == finding


def test_location_accepts_integer_seconds_from_json() -> None:
    """Accept a whole-number seconds value, as JSON numbers carry no int or float type."""
    location = Location.model_validate_json('{"seconds": 30}')

    assert location.seconds == 30.0


def test_location_accepts_python_key_path_name() -> None:
    """Build a location with the Python field name instead of the wire alias."""
    # populate_by_name accepts the Python field name at runtime.
    location = Location(key_path="cues[3].at.segment", frame=12)

    assert location.key_path == "cues[3].at.segment"
    assert json.loads(location.model_dump_json(by_alias=True, exclude_none=True)) == {
        "keyPath": "cues[3].at.segment",
        "frame": 12,
    }


def test_read_request_reads_one_json_object_from_a_stream() -> None:
    """Read one request from a stream holding exactly one JSON object."""
    stream = io.StringIO(json.dumps(_request_payload()) + "\n")

    request = read_request(stream)

    assert request == BridgeRequest.model_validate(_request_payload())


def test_write_response_writes_exactly_one_json_line() -> None:
    """Write one response as a single JSON line that parses back to the same model."""
    response = BridgeResponse.model_validate_json(json.dumps(_response_payload()))
    stream = io.StringIO()

    write_response(response, stream)

    text = stream.getvalue()
    assert text.endswith("\n")
    assert text.count("\n") == 1
    assert BridgeResponse.model_validate_json(text) == response


def test_write_response_omits_none_optional_fields_on_the_wire() -> None:
    """Omit unset optional finding and location fields instead of emitting nulls."""
    response = BridgeResponse(
        protocol=PROTOCOL_VERSION,
        ok=True,
        outputs={},
        findings=[
            Finding(
                code="CR-I0001",
                severity=Severity.INFO,
                message="Tool finished.",
                hint="No action needed.",
                location=Location(file="edit.yaml", line=1),
            ),
            Finding(
                code="CR-I0002",
                severity=Severity.INFO,
                message="Tool finished again.",
                hint="No action needed.",
            ),
        ],
        tool_version="0.1.0",
    )
    stream = io.StringIO()

    write_response(response, stream)

    text = stream.getvalue()
    payload = json.loads(text)
    assert payload["findings"] == [
        {
            "code": "CR-I0001",
            "severity": "info",
            "message": "Tool finished.",
            "hint": "No action needed.",
            "location": {"file": "edit.yaml", "line": 1},
        },
        {
            "code": "CR-I0002",
            "severity": "info",
            "message": "Tool finished again.",
            "hint": "No action needed.",
        },
    ]
    finding = payload["findings"][0]
    assert "docs" not in finding
    assert "data" not in finding
    assert "location" in finding
    bare_finding = payload["findings"][1]
    assert "location" not in bare_finding
    assert "docs" not in bare_finding
    assert "data" not in bare_finding
    assert '"location":null' not in text
    assert '"location": null' not in text
    assert '"docs":null' not in text
    assert '"docs": null' not in text
    assert '"data":null' not in text
    assert '"data": null' not in text
    assert BridgeResponse.model_validate_json(text) == response


def test_log_stderr_writes_one_json_line_with_extra_fields() -> None:
    """Write one log record as a JSON line carrying the level, message and fields."""
    stream = io.StringIO()

    log_stderr("info", "Echo complete.", stream=stream, operation="echo", count=2)

    text = stream.getvalue()
    assert text.count("\n") == 1
    assert json.loads(text) == {
        "level": "info",
        "msg": "Echo complete.",
        "operation": "echo",
        "count": 2,
    }


def test_log_stderr_redacts_secrets_in_message_and_fields() -> None:
    """Scrub credential-shaped values from structured log records."""
    stream = io.StringIO()

    log_stderr(
        "error",
        "upstream failed api_key=supersecretvalue",
        stream=stream,
        detail={"headers": ["Authorization: Bearer supersecretvalue"]},
        api_key="supersecretvalue",
        operation="echo",
    )

    text = stream.getvalue()
    assert "supersecretvalue" not in text
    record = json.loads(text)
    assert record["api_key"] == "[redacted]"
    assert record["detail"] == {"headers": ["Authorization: Bearer [redacted]"]}
    assert record["operation"] == "echo"
    assert "[redacted]" in record["msg"]


def test_write_response_defaults_to_stdout(capsys: pytest.CaptureFixture[str]) -> None:
    """Write one response to stdout when no stream is given.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    response = BridgeResponse.model_validate_json(json.dumps(_response_payload()))

    write_response(response)

    captured = capsys.readouterr()
    assert captured.err == ""
    assert BridgeResponse.model_validate_json(captured.out) == response


def test_log_stderr_defaults_to_stderr(capsys: pytest.CaptureFixture[str]) -> None:
    """Write one log record to stderr when no stream is given.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    log_stderr("warning", "Slow input.")

    captured = capsys.readouterr()
    assert captured.out == ""
    assert json.loads(captured.err) == {"level": "warning", "msg": "Slow input."}


def test_read_request_defaults_to_stdin(monkeypatch: pytest.MonkeyPatch) -> None:
    """Read one request from stdin when no stream is given.

    Args:
        monkeypatch: Pytest fixture for patching process globals.
    """
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(_request_payload())))

    request = read_request()

    assert request == BridgeRequest.model_validate(_request_payload())


def test_request_rejects_unsupported_protocol_version() -> None:
    """Reject a request whose protocol version is not the supported one."""
    payload = _request_payload()
    payload["protocol"] = 2

    with pytest.raises(ValidationError):
        BridgeRequest.model_validate(payload)


def test_request_rejects_missing_protocol() -> None:
    """Reject a request that omits the required protocol field."""
    payload = _request_payload()
    del payload["protocol"]

    with pytest.raises(ValidationError) as excinfo:
        BridgeRequest.model_validate(payload)

    assert excinfo.value.errors()[0]["loc"] == ("protocol",)
    assert "protocol" in BridgeRequest.model_json_schema()["required"]


def test_response_rejects_missing_protocol() -> None:
    """Reject a response that omits the required protocol field."""
    payload = _response_payload()
    del payload["protocol"]

    with pytest.raises(ValidationError) as excinfo:
        BridgeResponse.model_validate_json(json.dumps(payload))

    assert excinfo.value.errors()[0]["loc"] == ("protocol",)
    assert "protocol" in BridgeResponse.model_json_schema()["required"]


def test_response_rejects_unknown_fields() -> None:
    """Reject a response carrying a field the frozen protocol does not define."""
    payload = _response_payload()
    payload["unexpected"] = True

    with pytest.raises(ValidationError):
        BridgeResponse.model_validate_json(json.dumps(payload))


def test_response_rejects_missing_required_fields() -> None:
    """Reject a response that omits a required top-level field."""
    payload = _response_payload()
    del payload["tool_version"]

    with pytest.raises(ValidationError):
        BridgeResponse.model_validate_json(json.dumps(payload))


def test_location_rejects_negative_frame() -> None:
    """Reject a negative frame, since frames are integers from zero up."""
    with pytest.raises(ValidationError):
        Location(frame=-1)


def test_request_rejects_wrong_wire_types() -> None:
    """Reject a request whose operation is a number rather than a string."""
    payload = _request_payload()
    payload["operation"] = 3

    with pytest.raises(ValidationError):
        BridgeRequest.model_validate(payload)


def test_response_rejects_non_boolean_ok() -> None:
    """Reject a response whose ok flag is a string rather than a boolean."""
    payload = _response_payload()
    payload["ok"] = "yes"

    with pytest.raises(ValidationError):
        BridgeResponse.model_validate_json(json.dumps(payload))


def test_finding_rejects_unknown_severity() -> None:
    """Reject a finding whose severity is outside the frozen set."""
    with pytest.raises(ValidationError):
        Finding.model_validate(
            {
                "code": "CR-E0001",
                "severity": "fatal",
                "message": "Broken tool.",
                "hint": "Fix the tool.",
            }
        )
