"""Tests for deprecated CUTROOM_* -> CUTWRIGHT_* environment variable aliases."""

from __future__ import annotations

from cutwright_py.env_aliases import (
    apply_deprecated_env_aliases,
    reset_deprecated_env_alias_warnings,
)


def test_forwards_legacy_env_and_warns_once() -> None:
    """Forwards unset CUTWRIGHT_* vars from CUTROOM_* and warns only once."""
    reset_deprecated_env_alias_warnings()
    env: dict[str, str] = {"CUTROOM_GPU_LOCK_PATH": "/tmp/gpu.lock"}
    warnings: list[str] = []
    first = apply_deprecated_env_aliases(env, warnings.append)
    assert first == ["CUTROOM_GPU_LOCK_PATH"]
    assert env["CUTWRIGHT_GPU_LOCK_PATH"] == "/tmp/gpu.lock"
    assert warnings == [
        "warning: CUTROOM_GPU_LOCK_PATH is deprecated; use CUTWRIGHT_GPU_LOCK_PATH instead.\n"
    ]

    second = apply_deprecated_env_aliases(env, warnings.append)
    assert second == []
    assert len(warnings) == 1


def test_preserves_explicit_cutwright_env() -> None:
    """Preserves explicit CUTWRIGHT_* values over legacy CUTROOM_* values."""
    reset_deprecated_env_alias_warnings()
    env: dict[str, str] = {
        "CUTROOM_GPU_LOCK_PATH": "/old/gpu.lock",
        "CUTWRIGHT_GPU_LOCK_PATH": "/new/gpu.lock",
    }
    warnings: list[str] = []
    aliased = apply_deprecated_env_aliases(env, warnings.append)
    assert aliased == []
    assert env["CUTWRIGHT_GPU_LOCK_PATH"] == "/new/gpu.lock"
    assert len(warnings) == 1
