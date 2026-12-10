"""Shared GPU lock helper for CUDA-backed Cutroom Python tools."""

from __future__ import annotations

import fcntl
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Final

GPU_LOCK_PATH: Final = Path.home() / ".cache" / "sina-tools" / "gpu.lock"


@contextmanager
def gpu_lock(lock_path: Path | None = None) -> Iterator[None]:
    """Hold the shared GPU lock for one GPU run, blocking until it is free.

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
        yield
    finally:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()
