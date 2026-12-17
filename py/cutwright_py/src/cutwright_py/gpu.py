"""Shared GPU lock helper for CUDA-backed Cutwright Python tools."""

from __future__ import annotations

import fcntl
import json
import os
import socket
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Final

GPU_LOCK_PATH: Final = Path.home() / ".cache" / "cutwright" / "gpu.lock"
"""Default shared GPU lock path (architecture section 9).

The default is generic (task P14.08): an instance whose other tools
already share a different lock file points ``CUTWRIGHT_GPU_LOCK_PATH``
at it instead of the product naming that instance's tools folder.
"""

GPU_LOCK_PATH_ENV_VAR: Final = "CUTWRIGHT_GPU_LOCK_PATH"
"""Environment variable that overrides :data:`GPU_LOCK_PATH` (P14.08)."""


def default_gpu_lock_path() -> Path:
    """Resolve the effective shared GPU lock path.

    The ``CUTWRIGHT_GPU_LOCK_PATH`` override wins when set and non-blank;
    otherwise the generic default applies. This mirrors
    ``resolveGpuLockPath`` in the TypeScript core lock code, so both
    sides contend on the same lock file (task P14.08).

    Returns:
        The GPU lock file path to use when the caller names none.
    """
    override = os.environ.get(GPU_LOCK_PATH_ENV_VAR, "").strip()
    if override:
        return Path(override).expanduser()
    return GPU_LOCK_PATH


@contextmanager
def gpu_lock(lock_path: Path | None = None) -> Iterator[None]:
    """Hold the shared GPU lock for one GPU run, blocking until it is free.

    The protocol is the unified persistent-inode ``flock`` shared with
    the TypeScript executor (``FileLocks`` in ``packages/core``): the
    lock file is created once and never unlinked, the OS flock on that
    inode is the lock, and an ownership record (pid, host, token) is
    written into the file only while the flock is held, for diagnosis.
    A holder that dies releases the flock in the kernel, so no stale
    takeover (and no unlink of a live inode) ever happens.

    Args:
        lock_path: Lock file to take. Defaults to
            :func:`default_gpu_lock_path`: the generic
            ``~/.cache/cutwright/gpu.lock`` (architecture section 9), or
            the ``CUTWRIGHT_GPU_LOCK_PATH`` override when set (P14.08).

    Yields:
        Nothing; the lock is held for the ``with`` body and released on
        exit, including on error.
    """
    path = default_gpu_lock_path() if lock_path is None else lock_path
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = path.open("a+")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        record = {
            "pid": os.getpid(),
            "host": socket.gethostname(),
            "token": uuid.uuid4().hex,
        }
        handle.seek(0)
        handle.truncate()
        handle.write(json.dumps(record) + "\n")
        handle.flush()
        yield
    finally:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()
