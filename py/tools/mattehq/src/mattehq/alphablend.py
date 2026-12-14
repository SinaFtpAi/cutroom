"""Pure alpha blending between computed keyframes (task P8.07).

The lite ONNX engine computes the model alpha only on keyframes (every
``keyframe_every``-th frame) to stay cheap on the CPU. Frames between two
keyframes blend linearly between the neighbouring alphas, and frames after
the last keyframe hold it, exactly like the Studio ``mattehq --stride``
behaviour this module follows. Everything here is pure numpy so the
blend and its thresholds are unit-testable without a model or ffmpeg.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from numpy.typing import NDArray

__all__ = ["alpha_iou", "blend_frame", "intermediate_alphas"]


def blend_frame(
    first: NDArray[np.uint8], second: NDArray[np.uint8], fraction: float
) -> NDArray[np.uint8]:
    """Linearly blend two uint8 alpha frames by ``fraction`` toward ``second``.

    Args:
        first: Alpha at the earlier keyframe.
        second: Alpha at the later keyframe.
        fraction: Weight of ``second``, from 0 (only ``first``) to 1 (only
            ``second``).

    Returns:
        The blended uint8 alpha frame, clipped to 0 to 255.
    """
    blended = first.astype(np.float32) * (1.0 - fraction) + second.astype(np.float32) * fraction
    return np.clip(np.rint(blended), 0, 255).astype(np.uint8)


def intermediate_alphas(
    first: NDArray[np.uint8], second: NDArray[np.uint8], stride: int
) -> list[NDArray[np.uint8]]:
    """Alphas for the skipped frames between two keyframes ``stride`` apart.

    Args:
        first: Alpha at the earlier keyframe.
        second: Alpha at the later keyframe.
        stride: Distance between the keyframes in frames (the lite engine's
            ``keyframe_every``). A stride of 1 yields no intermediates.

    Returns:
        The ``stride - 1`` blended alphas at fractions 1/stride, 2/stride, ...
    """
    return [blend_frame(first, second, step / stride) for step in range(1, stride)]


def alpha_iou(
    first: NDArray[np.uint8], second: NDArray[np.uint8], *, threshold: int = 128
) -> float:
    """Intersection over union of two alpha frames binarized at ``threshold``.

    This is the bench quality metric of the matte engines (architecture
    section 15): the lite engine passes when its alpha agrees with the full
    BiRefNet reference at IoU 0.95 or better on sampled frames (P8.07).

    Args:
        first: Reference alpha frame.
        second: Candidate alpha frame of the same shape.
        threshold: Alpha value at or above which a pixel counts as person.

    Returns:
        IoU in [0, 1]. Two empty masks agree perfectly and return 1.0.
    """
    first_mask = first >= threshold
    second_mask = second >= threshold
    union = int(np.count_nonzero(first_mask | second_mask))
    if union == 0:
        return 1.0
    intersection = int(np.count_nonzero(first_mask & second_mask))
    return intersection / union
