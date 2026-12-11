"""Shared GPU lock helper for CUDA-backed Cutroom Python tools."""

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

GPU_LOCK_PATH: Final = Path.home() / ".cache" / "sina-tools" / "gpu.lock"
"""Default shared GPU lock path (architecture section 9)."""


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
        lock_path: Lock file to take. Defaults to the shared Studio lock
            at ``~/.cache/sina-tools/gpu.lock`` (architecture section 9).

    Yields:
        Nothing; the lock is held for the ``with`` body and released on
        exit, including on error.
    """
    path = GPU_LOCK_PATH if lock_path is None else lock_path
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
