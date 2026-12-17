"""Device resolution for the segment bridge operation (task P8.03).

The default install is CPU-first: `device auto` must resolve to the CPU
when no CUDA device is visible, and a refused `cuda` request must stop
with the registered finding instead of loading a CUDA-only stack.
"""

from __future__ import annotations

import pytest
from segment.cutwright_node import (
    ClickPoint,
    TrackRequest,
    _effective_device,
    _gpu_available,
)


def test_auto_resolves_to_cpu_without_a_visible_cuda_device(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`device auto` picks the CPU when torch sees no CUDA device."""
    monkeypatch.setattr("segment.cutwright_node._gpu_available", lambda: False)
    request = TrackRequest(points=[ClickPoint(x=10, y=20)], device="auto")

    device, finding = _effective_device(request)

    assert device == "cpu"
    assert finding is None


def test_cuda_request_refused_without_a_gpu_returns_a_finding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A `cuda` request without a GPU stops with the registered finding."""
    monkeypatch.setattr("segment.cutwright_node._gpu_available", lambda: False)
    request = TrackRequest(points=[ClickPoint(x=10, y=20)], device="cuda", allow_cpu_fallback=False)

    device, finding = _effective_device(request)

    assert device == "cuda"
    assert finding is not None
    assert finding.code == "CR-E2112"


def test_gpu_available_reports_false_without_torch_cuda(monkeypatch: pytest.MonkeyPatch) -> None:
    """`_gpu_available` is the single CUDA probe the resolver trusts."""
    import torch

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    assert _gpu_available() is False
