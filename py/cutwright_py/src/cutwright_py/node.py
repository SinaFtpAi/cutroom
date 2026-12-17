"""Bridge node registration and dispatch for Cutwright Python tools.

A tool module declares each operation with the :func:`node` decorator,
naming the pydantic request and response models for that operation.
:func:`run` then speaks architecture.md section 6 for one invocation:
read exactly one request from stdin, validate its params with the
operation's request model, call the handler, and write exactly one
response to stdout. Everything else goes to stderr as JSON lines
through :func:`cutwright_py.protocol.log_stderr`.

Exit codes follow section 6: 0 with ``ok: true``, 1 with ``ok: false``
and at least one error finding, and 2 when the invocation itself is
unusable (unknown operation, unreadable request, or a request whose
operation does not match the argument) so no half-formed response is
ever emitted for a request the tool could not even identify.
"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Final, Protocol, TextIO

from pydantic import BaseModel, ValidationError

from cutwright_py.protocol import (
    PROTOCOL_VERSION,
    BridgeRequest,
    BridgeResponse,
    Finding,
    Severity,
    log_stderr,
    read_request,
    redact_secret_values,
    sanitize_value,
    write_response,
)

__all__ = [
    "RegisteredNode",
    "node",
    "registered_nodes",
    "run",
]

EXIT_OK: Final = 0
"""Process exit for a response with ``ok: true`` (architecture section 6)."""

EXIT_TOOL_FAILURE: Final = 1
"""Process exit for a response with ``ok: false`` and an error finding."""

EXIT_PROTOCOL_FAILURE: Final = 2
"""Process exit when no well-formed response can be produced at all."""

_TOOL_FAILURE_CODE: Final = "CR-E2001"
"""Finding code for tool-side failures the dispatcher reports itself."""


class _ResponseModel(Protocol):
    """The part of an operation response model the dispatcher relies on.

    Attributes:
        outputs: Output name to file path, for the bridge envelope.
        findings: Every finding the handler produced, errors included.
    """

    outputs: dict[str, str]
    findings: list[Finding]


# One operation handler: validated params plus the full request in, the
# operation's response model out. Aliased because every registration
# signature spells this callable shape.
type _Handler[ParamsT: BaseModel, ResponseT: _ResponseModel] = Callable[
    [ParamsT, BridgeRequest], ResponseT
]


@dataclass(frozen=True)
class RegisteredNode[ParamsT: BaseModel, ResponseT: _ResponseModel]:
    """One bridge operation as registered by the :func:`node` decorator.

    Attributes:
        operation: Operation name the runner passes on the command line
            and in the request envelope.
        request_model: Pydantic model the request ``params`` must match.
        response_model: Pydantic model the handler returns; its
            ``outputs`` and ``findings`` become the envelope fields.
        handler: Callable receiving the validated params and the full
            request, returning the response model instance.
        tool_version: Version stamped on every response this operation
            produces.
    """

    operation: str
    request_model: type[ParamsT]
    response_model: type[ResponseT]
    handler: _Handler[ParamsT, ResponseT]
    tool_version: str


_REGISTRY: Final[dict[str, RegisteredNode[Any, Any]]] = {}
"""Operations registered in this process, keyed by operation name."""


def node[ParamsT: BaseModel, ResponseT: _ResponseModel](
    operation: str,
    request_model: type[ParamsT],
    response_model: type[ResponseT],
    *,
    tool_version: str = "0.1.0",
) -> Callable[[_Handler[ParamsT, ResponseT]], _Handler[ParamsT, ResponseT]]:
    """Register a handler as one bridge operation.

    Usage::

        @node("echo", EchoRequest, EchoResponse, tool_version=TOOL_VERSION)
        def echo_handler(params: EchoRequest, request: BridgeRequest) -> EchoResponse:
            ...

    The decorator returns the handler unchanged, so it stays callable
    directly in tests; registration only records it for dispatch and
    for JSON Schema generation (:mod:`cutwright_py.schema`).

    Args:
        operation: Operation name the runner invokes.
        request_model: Pydantic model for the request ``params``.
        response_model: Pydantic model the handler must return.
        tool_version: Version reported in responses from this operation.

    Returns:
        A decorator that registers the handler under ``operation``.
    """

    def decorator(
        handler: _Handler[ParamsT, ResponseT],
    ) -> _Handler[ParamsT, ResponseT]:
        """Register ``handler`` and return it unchanged.

        Args:
            handler: Operation handler to register.

        Returns:
            The same handler, so direct calls keep working.
        """
        _REGISTRY[operation] = RegisteredNode(
            operation=operation,
            request_model=request_model,
            response_model=response_model,
            handler=handler,
            tool_version=tool_version,
        )
        return handler

    return decorator


def registered_nodes() -> dict[str, RegisteredNode[Any, Any]]:
    """Return a copy of the operations registered in this process.

    Returns:
        A new dict keyed by operation name; mutating it does not
        affect the registry the dispatcher reads.
    """
    return dict(_REGISTRY)


def _failure_response(
    tool_version: str, message: str, hint: str, data: dict[str, Any]
) -> BridgeResponse:
    """Build the one error response the dispatcher writes itself.

    Args:
        tool_version: Version of the operation that failed.
        message: One sentence saying what went wrong.
        hint: One sentence saying what to do about it.
        data: Machine-readable details attached to the finding.

    Returns:
        An ``ok: false`` bridge response carrying one error finding.
    """
    # Every dispatcher-built finding crosses the wire export boundary:
    # scrub the message, hint and nested data so exception text that
    # quotes a credential cannot reach run logs or JSON output
    # (R5b P2 finding 9).
    finding = Finding(
        code=_TOOL_FAILURE_CODE,
        severity=Severity.ERROR,
        message=redact_secret_values(message),
        hint=redact_secret_values(hint),
        data=sanitize_value(data),
    )
    return BridgeResponse(
        protocol=PROTOCOL_VERSION,
        ok=False,
        outputs={},
        findings=[finding],
        tool_version=tool_version,
    )


def _validation_details(error: ValidationError) -> list[dict[str, Any]]:
    """Reduce a validation error to JSON-safe loc, message and type rows.

    Raw ``ValidationError.errors()`` rows can carry exception objects in
    ``ctx``, which the wire response could not serialize; the runner
    only needs where each value failed and why.

    Args:
        error: The validation failure from an operation request model.

    Returns:
        One JSON-safe dict per validation problem.
    """
    return [
        {
            "loc": [str(part) for part in item["loc"]],
            "msg": item["msg"],
            "type": item["type"],
        }
        for item in error.errors()
    ]


def run(
    operation: str,
    *,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Dispatch one bridge invocation for ``operation`` over stdio.

    Reads and validates the single request, validates its params with
    the operation's request model, calls the handler, and writes the
    single response. Handler exceptions and invalid params become an
    ``ok: false`` response with exit 1 rather than a crash with no
    response, so the runner always sees the frozen stdout shape.

    Args:
        operation: Operation named on the tool's command line; the
            request envelope must name the same operation.
        stdin: Text stream to read the request from. Defaults to
            ``sys.stdin``.
        stdout: Text stream to write the response to. Defaults to
            ``sys.stdout``.
        stderr: Text stream for JSON log lines. Defaults to
            ``sys.stderr``.

    Returns:
        0 when the response is ``ok: true``, 1 when it carries an
        error finding, and 2 when no response could be produced.
    """
    registered = _REGISTRY.get(operation)
    if registered is None:
        log_stderr(
            "error",
            f"Unknown bridge operation: {operation}.",
            stream=stderr,
            operation=operation,
        )
        return EXIT_PROTOCOL_FAILURE
    try:
        request = read_request(stdin)
    except ValidationError as error:
        log_stderr(
            "error",
            f"Unreadable bridge request for operation {operation}: {error}",
            stream=stderr,
            operation=operation,
        )
        return EXIT_PROTOCOL_FAILURE
    if request.operation != operation:
        log_stderr(
            "error",
            f"Bridge request operation {request.operation!r} does not match {operation!r}.",
            stream=stderr,
            operation=operation,
        )
        return EXIT_PROTOCOL_FAILURE
    try:
        params = registered.request_model.model_validate(request.params)
    except ValidationError as error:
        response = _failure_response(
            registered.tool_version,
            f"Invalid params for operation {operation}.",
            "Fix the request params to match the operation request model.",
            {"errors": _validation_details(error)},
        )
        write_response(response, stdout)
        return EXIT_TOOL_FAILURE
    try:
        result = registered.handler(params, request)
    except Exception as error:
        # A crashing handler still owes the runner one well-formed
        # response; the traceback-bound detail travels in `data` and
        # the stderr log line instead of an unhandled exception.
        log_stderr(
            "error",
            f"Bridge operation {operation} failed: {error}",
            stream=stderr,
            operation=operation,
        )
        # The exception text joins the message itself: the human
        # renderer shows message and hint only, so the reason must
        # not hide in finding data alone.
        response = _failure_response(
            registered.tool_version,
            f"Bridge operation {operation} failed: {error}",
            "Fix the tool or its inputs so the operation succeeds, then run again.",
            {"error": str(error)},
        )
        write_response(response, stdout)
        return EXIT_TOOL_FAILURE
    ok = not any(finding.severity is Severity.ERROR for finding in result.findings)
    # Handler findings cross the same export boundary as dispatcher
    # ones: scrub messages, hints and nested finding data (outputs
    # are functional paths, not diagnostics, and stay untouched).
    safe_findings = [
        item.model_copy(
            update={
                "message": redact_secret_values(item.message),
                "hint": redact_secret_values(item.hint),
                "data": sanitize_value(item.data) if item.data is not None else None,
            }
        )
        for item in result.findings
    ]
    response = BridgeResponse(
        protocol=PROTOCOL_VERSION,
        ok=ok,
        outputs=result.outputs,
        findings=safe_findings,
        tool_version=registered.tool_version,
    )
    write_response(response, stdout)
    return EXIT_OK if ok else EXIT_TOOL_FAILURE
