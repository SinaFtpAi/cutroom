"""Shared Cutwright Python bridge protocol and runner helpers."""

from cutwright_py.env_aliases import (
    apply_deprecated_env_aliases,
    reset_deprecated_env_alias_warnings,
)
from cutwright_py.gpu import GPU_LOCK_PATH, GPU_LOCK_PATH_ENV_VAR, default_gpu_lock_path, gpu_lock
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

apply_deprecated_env_aliases()

__all__ = [
    "GPU_LOCK_PATH",
    "GPU_LOCK_PATH_ENV_VAR",
    "PROTOCOL_VERSION",
    "BridgeRequest",
    "BridgeResponse",
    "Finding",
    "Location",
    "Severity",
    "apply_deprecated_env_aliases",
    "default_gpu_lock_path",
    "gpu_lock",
    "log_stderr",
    "read_request",
    "reset_deprecated_env_alias_warnings",
    "write_response",
]
