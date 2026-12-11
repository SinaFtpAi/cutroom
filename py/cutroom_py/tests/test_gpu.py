"""Tests for the unified GPU flock protocol (R5b P2 finding 2)."""

import json
import os
import subprocess
from pathlib import Path

import pytest

from cutroom_py.gpu import gpu_lock


def test_gpu_lock_writes_owner_record_and_never_unlinks(tmp_path: Path) -> None:
    """The lock file persists after release and names the holder."""
    lock_path = tmp_path / "gpu.lock"
    with gpu_lock(lock_path):
        record = json.loads(lock_path.read_text(encoding="utf-8"))
        assert record["pid"] == os.getpid()
        assert record["host"]
        assert record["token"]
        # A non-blocking flock from another process must fail while held.
        contended = subprocess.run(
            ["flock", "-n", str(lock_path), "true"],
            capture_output=True,
            check=False,
            timeout=30,
        )
        assert contended.returncode != 0
    # Persistent inode: the file stays for the next contender.
    assert lock_path.exists()
    free = subprocess.run(
        ["flock", "-n", str(lock_path), "true"],
        capture_output=True,
        check=False,
        timeout=30,
    )
    assert free.returncode == 0


def test_gpu_lock_releases_on_error(tmp_path: Path) -> None:
    """An exception inside the body still frees the flock."""
    lock_path = tmp_path / "gpu-error.lock"
    with pytest.raises(RuntimeError, match="boom"), gpu_lock(lock_path):
        raise RuntimeError("boom")
    free = subprocess.run(
        ["flock", "-n", str(lock_path), "true"],
        capture_output=True,
        check=False,
        timeout=30,
    )
    assert free.returncode == 0
