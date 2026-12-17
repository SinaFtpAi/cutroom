"""Guard the remaining Python type-ignore suppressions under ``py/``.

Every suppression must name a specific mypy error code and explain in a
``# reason: ...`` comment why the code cannot be typed. The count is
capped at the hardened baseline, so new bare suppressions fail this test.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

PY_ROOT = Path(__file__).resolve().parents[2]
"""The workspace ``py/`` directory holding every Python source file."""

MAX_TYPE_IGNORES = 8
"""Largest allowed number of ``type: ignore`` lines in ``py/``."""

_EXCLUDED_DIRS = frozenset(
    {".venv", "__pycache__", ".mypy_cache", ".pytest_cache", "node_modules"}
)
_TYPE_IGNORE_MARKER = re.compile(r"#\s*type:\s*ignore\b")
_SPECIFIC_CODE = re.compile(r"#\s*type:\s*ignore\[[^\]\s]+\]")
_REASON_COMMENT = re.compile(r"#\s*reason:\s*\S")


def _python_files() -> list[Path]:
    """Return every Python source file under ``py/`` except tool caches.

    Returns:
        Sorted source paths rooted under :data:`PY_ROOT`.
    """
    files: list[Path] = []
    for directory, dirnames, filenames in os.walk(PY_ROOT):
        dirnames[:] = [name for name in dirnames if name not in _EXCLUDED_DIRS]
        for filename in filenames:
            if filename.endswith(".py"):
                files.append(Path(directory) / filename)
    return sorted(files)


def test_remaining_type_ignores_are_typed_explained_and_capped() -> None:
    """Every suppression names an error code and reason, and the total stays capped."""
    offenders: list[str] = []
    total = 0
    for path in _python_files():
        relative = path.relative_to(PY_ROOT)
        for line_number, line in enumerate(
            path.read_text(encoding="utf-8").splitlines(), start=1
        ):
            if _TYPE_IGNORE_MARKER.search(line) is None:
                continue
            total += 1
            location = f"{relative}:{line_number}"
            if _SPECIFIC_CODE.search(line) is None:
                offenders.append(f"{location}: missing specific error code in brackets")
            if _REASON_COMMENT.search(line) is None:
                offenders.append(f"{location}: missing '# reason: ...' explanation")
    assert not offenders, "\n".join(offenders)
    assert total <= MAX_TYPE_IGNORES, (
        f"found {total} type-ignore lines under py/; cap is {MAX_TYPE_IGNORES}"
    )
