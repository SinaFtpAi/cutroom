"""Tests for the unified GPU flock protocol (R5b P2 finding 2)."""

import json
import os
import subprocess
from pathlib import Path

import pytest

from cutwright_py.gpu import GPU_LOCK_PATH, GPU_LOCK_PATH_ENV_VAR, default_gpu_lock_path, gpu_lock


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


def test_default_gpu_lock_path_is_generic_and_honours_the_env_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """P14.08: the default names no private folder; the env var wins."""
    assert Path.home() / ".cache" / "cutwright" / "gpu.lock" == GPU_LOCK_PATH
    monkeypatch.delenv(GPU_LOCK_PATH_ENV_VAR, raising=False)
    assert default_gpu_lock_path() == GPU_LOCK_PATH
    # A blank override counts as unset, so a stray empty CI variable
    # cannot point every tool at the working directory.
    monkeypatch.setenv(GPU_LOCK_PATH_ENV_VAR, "   ")
    assert default_gpu_lock_path() == GPU_LOCK_PATH
    override = tmp_path / "shared" / "gpu.lock"
    monkeypatch.setenv(GPU_LOCK_PATH_ENV_VAR, str(override))
    assert default_gpu_lock_path() == override
    # And gpu_lock() with no explicit path takes that override file, so
    # every tool of the instance contends on one shared lock.
    with gpu_lock():
        assert override.exists()
    assert override.exists()
