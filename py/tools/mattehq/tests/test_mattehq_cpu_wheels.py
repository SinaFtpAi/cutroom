"""Pin the default torch build to the CPU wheels (task P8.03).

Before P8.03 every torch tool pulled the cu126 build, so a CPU-only
machine downloaded several GB of CUDA libraries it could never use.
The default install now locks torch to the PyTorch CPU index; the
`CUTWRIGHT_TORCH=cu126` setup opt-in is the only path to a CUDA build.
"""

from __future__ import annotations

import os

import pytest

# The opt-in install deliberately carries the CUDA build, so the CPU
# assertion only applies to the default install (setup.sh, P8.03).
CUDA_OPT_IN = os.environ.get("CUTWRIGHT_TORCH") == "cu126"


@pytest.mark.skipif(CUDA_OPT_IN, reason="CUTWRIGHT_TORCH=cu126 installs the CUDA build")
def test_default_torch_build_has_no_cuda() -> None:
    """The default install resolves torch to a build without CUDA."""
    import torch

    assert torch.version.cuda is None
