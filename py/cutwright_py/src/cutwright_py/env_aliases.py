"""Deprecated CUTROOM_* -> CUTWRIGHT_* environment variable alias shim."""

from __future__ import annotations

import os
import sys
from collections.abc import Callable, MutableMapping

_LEGACY_PREFIX = "CUTROOM_"
_CURRENT_PREFIX = "CUTWRIGHT_"
_WARNED_KEYS: set[str] = set()


def _default_warn(message: str) -> None:
    sys.stderr.write(message)


def apply_deprecated_env_aliases(
    env: MutableMapping[str, str] | None = None,
    warn: Callable[[str], None] | None = None,
) -> list[str]:
    """Copy unset CUTWRIGHT_* vars from legacy CUTROOM_* vars and warn once."""
    target_env = os.environ if env is None else env
    emit = _default_warn if warn is None else warn
    aliased: list[str] = []
    for key, value in list(target_env.items()):
        if not key.startswith(_LEGACY_PREFIX):
            continue
        target_key = f"{_CURRENT_PREFIX}{key[len(_LEGACY_PREFIX) :]}"
        if target_key not in target_env:
            target_env[target_key] = value
            aliased.append(key)
        if key not in _WARNED_KEYS:
            _WARNED_KEYS.add(key)
            emit(f"warning: {key} is deprecated; use {target_key} instead.\n")
    return aliased


def reset_deprecated_env_alias_warnings() -> None:
    """Clear the one-time deprecation warning cache (for unit tests)."""
    _WARNED_KEYS.clear()
