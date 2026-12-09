"""Makes the CUDA 12 cuBLAS findable for CTranslate2.

CTranslate2 (used by the Taraneh fast path and by faster-whisper) is built for CUDA 12 and
opens ``libcublas.so.12`` by name at run time. torch brings CUDA 13 libraries, and the
``nvidia-cublas-cu12`` wheel puts its copy under ``site-packages/nvidia/cublas/lib``, which
the loader does not search. Loading that copy once by its full path is enough: a later
open by name finds the library already in the process.
"""

from __future__ import annotations

import ctypes
import sys
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence


class CublasPreloader:
    """Loads the cuBLAS 12 library from the ``nvidia-cublas-cu12`` wheel, if installed."""

    SONAME = "libcublas.so.12"
    WHEEL_DIR = ("nvidia", "cublas", "lib")

    def __init__(
        self,
        search_paths: Sequence[str] | None = None,
        loader: Callable[[str], object] = ctypes.CDLL,
    ) -> None:
        """Takes where to look (default ``sys.path``) and how to load a shared library."""
        self._paths = list(sys.path if search_paths is None else search_paths)
        self._loader = loader

    def find(self) -> Path | None:
        """Returns the wheel's ``libcublas.so.12``, or None when the wheel is missing."""
        for entry in self._paths:
            candidate = Path(entry, *self.WHEEL_DIR, self.SONAME)
            if candidate.is_file():
                return candidate
        return None

    def load(self) -> bool:
        """Loads the library in local scope, so torch keeps its own cuBLAS; True on success."""
        path = self.find()
        if path is None:
            return False
        try:
            self._loader(str(path))
        except OSError:
            return False
        return True
