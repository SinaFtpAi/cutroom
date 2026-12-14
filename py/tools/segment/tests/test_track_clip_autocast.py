"""Autocast choice inside ``track_clip`` (task P8.03 fix).

The segment README promises float32 on the CPU. A CPU ``bfloat16``
autocast would silently halve the precision of every SAM propagation
step, so the CPU branch must run with no autocast at all while the CUDA
branch keeps its ``bfloat16`` autocast. These tests drive the real
``track_clip`` with a fake torch and a fake SAM predictor, so the
autocast call itself (not a copy of it) is what gets pinned.
"""

from __future__ import annotations

import sys
import types
from collections.abc import Iterator
from contextlib import nullcontext
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from numpy.typing import NDArray
from segment import segment as segment_module


class _FakeTensor:
    """Smallest tensor stand-in ``track_clip`` needs to build a mask."""

    def __init__(self, values: NDArray[Any]) -> None:
        """Wrap one numpy array as the fake logits.

        Args:
            values: Array the fake tensor carries.
        """
        self._values = values

    def __getitem__(self, key: tuple[int, int]) -> _FakeTensor:
        """Index one object/frame plane, like a logits tensor.

        Args:
            key: The ``(object, frame)`` index ``track_clip`` uses.

        Returns:
            The selected plane as a fake tensor.
        """
        return _FakeTensor(self._values[key])

    def __gt__(self, other: float) -> _FakeTensor:
        """Threshold logits into a boolean mask plane.

        Args:
            other: Logit threshold (0.0 in ``track_clip``).

        Returns:
            The boolean comparison as a fake tensor.
        """
        return _FakeTensor(self._values > other)

    def to(self, dtype: object) -> _FakeTensor:
        """Ignore the cast ``track_clip`` asks for and stay unchanged.

        Args:
            dtype: Target dtype the caller named (unused by the fake).

        Returns:
            This tensor, unchanged.
        """
        return self

    def cpu(self) -> _FakeTensor:
        """Pretend the tensor already lives on the CPU.

        Returns:
            This tensor, unchanged.
        """
        return self

    def numpy(self) -> NDArray[Any]:
        """Hand back the wrapped array.

        Returns:
            The wrapped numpy array.
        """
        return self._values


class _FakePredictor:
    """SAM video predictor double that yields one positive mask frame."""

    def init_state(
        self, folder: str, *, offload_video_to_cpu: bool, offload_state_to_cpu: bool
    ) -> str:
        """Accept the frames folder and offload flags.

        Args:
            folder: JPEG frames folder (unused by the fake).
            offload_video_to_cpu: Offload flag (unused by the fake).
            offload_state_to_cpu: Offload flag (unused by the fake).

        Returns:
            A stand-in predictor state.
        """
        return "state"

    def add_new_points_or_box(
        self,
        state: str,
        *,
        frame_idx: int,
        obj_id: int,
        points: NDArray[Any] | None,
        labels: NDArray[Any] | None,
        box: NDArray[Any] | None,
    ) -> None:
        """Accept the prompt without recording it.

        Args:
            state: Predictor state from ``init_state``.
            frame_idx: Prompt frame index.
            obj_id: Object id being prompted.
            points: Positive click points.
            labels: Point labels matching ``points``.
            box: Optional prompt box.
        """

    def propagate_in_video(
        self, state: str, *, start_frame_idx: int, reverse: bool
    ) -> Iterator[tuple[int, list[int], _FakeTensor]]:
        """Yield frame 0 with an all-positive logits plane.

        Args:
            state: Predictor state from ``init_state``.
            start_frame_idx: First frame to propagate from.
            reverse: Propagation direction.

        Yields:
            One ``(frame_idx, obj_ids, logits)`` triple per frame.
        """
        logits = _FakeTensor(np.ones((1, 1, 2, 2), dtype=np.float32))
        yield 0, [1], logits


def _install_fakes(
    monkeypatch: pytest.MonkeyPatch, predictor: _FakePredictor
) -> list[tuple[str, object]]:
    """Install the fake torch and SAM modules ``track_clip`` imports lazily.

    Args:
        monkeypatch: Pytest fixture for patching modules and functions.
        predictor: Fake predictor the fake SAM builder must return.

    Returns:
        The ``(device_type, dtype)`` list every ``autocast`` call appends to.
    """
    autocast_calls: list[tuple[str, object]] = []

    def fake_autocast(device_type: str, dtype: object = None) -> Any:
        """Record one autocast request and enter a no-op context.

        Args:
            device_type: ``"cpu"`` or ``"cuda"`` as passed by the caller.
            dtype: Autocast dtype as passed by the caller.

        Returns:
            A null context manager.
        """
        autocast_calls.append((device_type, dtype))
        return nullcontext()

    fake_torch = types.ModuleType("torch")
    fake_torch.bfloat16 = "bfloat16"  # type: ignore[attr-defined]
    fake_torch.uint8 = "uint8"  # type: ignore[attr-defined]
    fake_torch.autocast = fake_autocast  # type: ignore[attr-defined]
    fake_torch.inference_mode = nullcontext  # type: ignore[attr-defined]
    fake_torch.cuda = types.SimpleNamespace(  # type: ignore[attr-defined]
        reset_peak_memory_stats=lambda: None,
        synchronize=lambda: None,
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)

    fake_sam2 = types.ModuleType("sam2")
    fake_build = types.ModuleType("sam2.build_sam")

    def fake_build_predictor(
        config: str, checkpoint: str, device: str = "cpu"
    ) -> _FakePredictor:
        """Return the fake predictor whatever config/checkpoint was asked.

        Args:
            config: SAM config path (unused by the fake).
            checkpoint: Checkpoint path (unused by the fake).
            device: Device the caller resolved (unused by the fake).

        Returns:
            The fake predictor.
        """
        return predictor

    fake_build.build_sam2_video_predictor = fake_build_predictor  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "sam2", fake_sam2)
    monkeypatch.setitem(sys.modules, "sam2.build_sam", fake_build)
    return autocast_calls


@pytest.mark.parametrize(
    ("device", "expected_calls"),
    [
        ("cpu", []),
        ("cuda", [("cuda", "bfloat16")]),
    ],
)
def test_track_clip_autocast_matches_the_device(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    device: str,
    expected_calls: list[tuple[str, object]],
) -> None:
    """Run ``track_clip`` in float32 on the CPU and bfloat16 on CUDA.

    Args:
        tmp_path: Pytest temp directory for the clip and mask paths.
        monkeypatch: Pytest fixture for faking torch, SAM, probe and IO.
        device: Device passed to ``track_clip``.
        expected_calls: Autocast calls the device branch must make.
    """
    written: dict[int, NDArray[Any]] = {}

    def fake_write_mask_video(
        masks: dict[int, NDArray[Any]],
        count: int,
        width: int,
        height: int,
        fps: Fraction,
        out: Path,
    ) -> None:
        """Record the masks ``track_clip`` built instead of encoding them.

        Args:
            masks: Frame index to mask plane built by the run.
            count: Total frames of the clip.
            width: Clip width in pixels.
            height: Clip height in pixels.
            fps: Clip frame rate.
            out: Mask video path (unused by the fake).
        """
        written.update(masks)

    monkeypatch.setattr(segment_module, "probe", lambda clip: (2, 2, Fraction(25, 1)))
    monkeypatch.setattr(segment_module, "extract_frames", lambda clip, folder: 1)
    monkeypatch.setattr(segment_module, "write_mask_video", fake_write_mask_video)
    autocast_calls = _install_fakes(monkeypatch, _FakePredictor())

    report = segment_module.track_clip(
        tmp_path / "clip.mp4",
        tmp_path / "mask.mp4",
        points=[(1.0, 1.0)],
        box=None,
        frame=0,
        device=device,
        checkpoint_path=tmp_path / "sam2.1_hiera_large.pt",
        sam2_dir=tmp_path / "sam2",
        log=lambda line: None,
    )

    assert autocast_calls == expected_calls
    assert report.device == device
    assert written[0].any()
