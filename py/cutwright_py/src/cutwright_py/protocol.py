"""Bridge protocol models shared by every Cutwright Python node.

The models mirror the frozen interfaces in ``plan/architecture.md`` sections
4 and 6: findings and locations on the way out, and one JSON request and one
JSON response per node invocation. A tool receives exactly one request on
stdin and writes exactly one response on stdout; everything else goes to
stderr as JSON lines through :func:`log_stderr`.

Validation note: ``ConfigDict(strict=True)`` expects wire input as JSON via
``model_validate_json`` (which :func:`read_request` uses), where JSON values
arrive with their native JSON types and ``Severity`` validates from its
string form. Python callers constructing models directly instead pass
``Severity`` enum members (such as ``Severity.ERROR``) themselves rather
than plain strings, which strict mode would reject from a Python dict.
"""

import json
import re
import sys
from enum import StrEnum
from typing import Annotated, Any, Final, Literal, TextIO

from pydantic import BaseModel, ConfigDict, Field

__all__ = [
    "PROTOCOL_VERSION",
    "BridgeRequest",
    "BridgeResponse",
    "Finding",
    "Location",
    "Severity",
    "log_stderr",
    "read_request",
    "redact_secret_values",
    "sanitize_value",
    "write_response",
]

PROTOCOL_VERSION: Final[Literal[1]] = 1
"""The only bridge protocol version this module speaks."""

_SECRET_VALUE_REPLACEMENTS: Final[tuple[tuple[re.Pattern[str], str], ...]] = (
    (re.compile(r"\b(bearer)(\s+)[^\s,;}\]]+", re.IGNORECASE), r"\1\2[redacted]"),
    (
        re.compile(
            r"\b([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|"
            r"authorization|password|passwd|secret|token|credential)[A-Za-z0-9_-]*)"
            r"(\s*[:=]\s*)(?!(?i:bearer)\s)(\"[^\"]*\"|'[^']*'|[^\s,;}\]]+)",
            re.IGNORECASE,
        ),
        r"\1\2[redacted]",
    ),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{8,}"), "[redacted]"),
)
"""Secret shapes a tool could echo: credential ``name=value`` pairs, bearer
tokens and ``sk-...`` API keys. Mirrors the TypeScript runner redaction."""

_SECRET_KEY_PATTERN: Final = re.compile(
    r"(?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|password|"
    r"passwd|secret|credentials?|private[_-]?key)$|^tokens?$",
    re.IGNORECASE,
)
"""Keys whose whole value is a credential: the key ends with a credential
word (so ``token_count`` stays a count) or is exactly ``token``/``tokens``."""


def redact_secret_values(text: str) -> str:
    """Redact secret-shaped values inside one string.

    Args:
        text: Raw tool-provided text.

    Returns:
        The text with credential values replaced by ``[redacted]`` and
        every other character (including whitespace) untouched.
    """
    redacted = text
    for pattern, replacement in _SECRET_VALUE_REPLACEMENTS:
        redacted = pattern.sub(replacement, redacted)
    return redacted


def sanitize_value(value: Any) -> Any:
    """Redact secrets in an arbitrary JSON-shaped value.

    Strings get :func:`redact_secret_values`; dicts and lists recurse;
    a value under a credential-shaped key is replaced wholesale. This
    scrubs structured log fields and nested finding data at every
    export boundary, so a secret a tool printed never reaches run
    logs or JSON output (R5b P2 finding 9, mirroring the TS runner).

    Args:
        value: JSON-shaped value from a tool or a finding being built.

    Returns:
        A redacted copy of the value; non-container scalars pass through.
    """
    if isinstance(value, str):
        return redact_secret_values(value)
    if isinstance(value, dict):
        sanitized: dict[Any, Any] = {}
        for key, entry_value in value.items():
            if isinstance(key, str) and _SECRET_KEY_PATTERN.search(key):
                sanitized[key] = "[redacted]"
            else:
                sanitized[key] = sanitize_value(entry_value)
        return sanitized
    if isinstance(value, (list, tuple)):
        return [sanitize_value(item) for item in value]
    return value


class Severity(StrEnum):
    """How serious a finding is, from architecture.md section 4."""

    ERROR = "error"
    WARNING = "warning"
    INFO = "info"


class _StrictBaseModel(BaseModel):
    """Base class for wire models that reject anything not in the frozen shape."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True, populate_by_name=True)


class Location(_StrictBaseModel):
    """Where a finding occurred, from architecture.md section 4.

    Attributes:
        file: Path of the file the finding points at, if any.
        line: 1-based line number in ``file``, if any.
        column: 1-based column number in ``file``, if any.
        key_path: Key path inside the file, such as ``cues[3].at.word``.
            Serialized under the wire name ``keyPath``.
        frame: Integer frame number where the finding occurred, if any.
        seconds: Time in seconds where the finding occurred, if any.
        node: Id of the graph node the finding belongs to, if any.
        selector: CSS-style selector the finding points at, if any.
    """

    file: str | None = None
    line: int | None = None
    column: int | None = None
    key_path: str | None = Field(default=None, alias="keyPath")
    frame: Annotated[int, Field(ge=0)] | None = None
    seconds: float | None = None
    node: str | None = None
    selector: str | None = None


class Finding(_StrictBaseModel):
    """One typed problem or note reported by a tool, from architecture.md section 4.

    Attributes:
        code: Registry id such as ``CR-E1203``; the letter after the dash
            names the severity class (E error, W warning, I info).
        severity: How serious the finding is.
        message: One sentence saying what is wrong, in plain words.
        hint: One sentence saying what to do about it.
        location: Exact place the finding points at, if it has one.
        docs: Path of the finding's documentation page, if any.
        data: Machine-readable details attached by the reporting tool.
    """

    code: str
    severity: Severity
    message: str
    hint: str
    location: Location | None = None
    docs: str | None = None
    data: dict[str, Any] | None = None


class BridgeRequest(_StrictBaseModel):
    """The single JSON object a Python node receives on stdin, per section 6.

    Attributes:
        protocol: Bridge protocol version; only version 1 is supported.
        operation: Name of the operation the tool should perform.
        params: Operation-specific parameters, validated by the tool itself.
        inputs: Input name to file path, for every input the node declared.
        out_dir: Directory the tool moves its finished outputs into.
        tmp_dir: Scratch directory the tool writes outputs to while running.
    """

    protocol: Literal[1]
    operation: str
    params: dict[str, Any]
    inputs: dict[str, str]
    out_dir: str
    tmp_dir: str


class BridgeResponse(_StrictBaseModel):
    """The single JSON object a Python node writes on stdout, per section 6.

    Attributes:
        protocol: Bridge protocol version; only version 1 is supported.
        ok: True when the operation succeeded and outputs are ready.
        outputs: Output name to file path, for every output the node declared.
        findings: Every finding the tool produced, errors included.
        tool_version: Version of the tool that produced this response.
    """

    protocol: Literal[1]
    ok: bool
    outputs: dict[str, str]
    findings: list[Finding]
    tool_version: str


def read_request(stream: TextIO | None = None) -> BridgeRequest:
    """Read and validate the one bridge request arriving on stdin.

    Args:
        stream: Text stream to read from. Defaults to ``sys.stdin``.

    Returns:
        The validated bridge request.

    Raises:
        ValidationError: If the input is empty, is not valid JSON, or does
            not match the frozen request shape.
    """
    source = sys.stdin if stream is None else stream
    return BridgeRequest.model_validate_json(source.read())


def write_response(response: BridgeResponse, stream: TextIO | None = None) -> None:
    """Write one bridge response as the single JSON line on stdout.

    This function is the only sanctioned writer to a Python node's stdout,
    so nothing else may be printed there. The response is written followed
    by a newline and flushed, leaving the stream ready for process exit.

    Args:
        response: The response to serialize with the wire field names.
        stream: Text stream to write to. Defaults to ``sys.stdout``.

    Raises:
        OSError: If the stream cannot be written to or flushed.
    """
    destination = sys.stdout if stream is None else stream
    destination.write(response.model_dump_json(by_alias=True, exclude_none=True) + "\n")
    destination.flush()


def log_stderr(
    level: str,
    msg: str,
    *,
    stream: TextIO | None = None,
    **fields: Any,
) -> None:
    """Write one JSON log line to stderr, which the runner forwards to the log.

    The record always carries ``level`` and ``msg``; any extra fields are
    merged in as additional JSON keys. Field values must be JSON
    serializable, and keys must not shadow ``level``, ``msg`` or ``stream``.
    Secret-shaped values are redacted from the message and every field
    (nested included) before writing.

    Args:
        level: Log level name, such as ``info`` or ``error``.
        msg: Human-readable log message.
        stream: Text stream to write to. Defaults to ``sys.stderr``.
        **fields: Extra JSON-serializable values to attach to the record.

    Raises:
        TypeError: If a field value is not JSON serializable.
    """
    destination = sys.stderr if stream is None else stream
    # Structured logs are an export boundary (R5b P2 finding 9): scrub
    # the message and every field, nested included, before the line
    # can reach a run log, so an upstream exception quoting a
    # credential never travels further than this process.
    payload: Any = sanitize_value({"level": level, "msg": msg, **fields})
    destination.write(json.dumps(payload, ensure_ascii=False, sort_keys=True) + "\n")
    destination.flush()
