"""Guided-filter edge refinement of an upscaled alpha (task P8.07 part b).

The lite engine runs BiRefNet_lite at 512 px and upscales the alpha to the
full frame size, which softens person edges. Refining that alpha with a
guided filter against the full-size RGB frame (He et al., guided image
filtering) snaps the alpha edge back to the image edge, because the filter
transfers local structure from the guide into the alpha.

The implementation uses only OpenCV core box filters (``cv2.boxFilter``;
OpenCV is Apache-2.0), so it needs no contrib ``ximgproc`` build and stays a
pure function of its two inputs. The filter math, per window of radius
``r`` with regularisation ``eps``: ``a = cov(I, p) / (var(I) + eps)`` and
``b = mean(p) - a * mean(I)``, then ``q = mean(a) * I + mean(b)`` where
``I`` is the grayscale guide and ``p`` the alpha. A flat guide gives
``a = 0`` and returns the locally averaged alpha, so flat regions and
constant alphas pass through unchanged.
"""

from __future__ import annotations

import numpy as np
from numpy.typing import NDArray

__all__ = ["guided_filter_refine"]

_DEFAULT_RADIUS: int = 4
"""Box radius in pixels; 4 matches the fast guided filter used by RVM refiners."""

_DEFAULT_EPS: float = 1e-4
"""Edge regularisation on the guide variance (guide scaled to [0, 1])."""


def guided_filter_refine(
    alpha: NDArray[np.uint8],
    rgb: NDArray[np.uint8],
    *,
    radius: int = _DEFAULT_RADIUS,
    eps: float = _DEFAULT_EPS,
) -> NDArray[np.uint8]:
    """Refine ``alpha`` so its edges follow the edges of ``rgb``.

    Both frames must share height and width. The alpha may come from a
    512 px lite pass upscaled to full size; the guide is the full-size
    source frame.

    Args:
        alpha: ``(height, width)`` uint8 alpha to refine.
        rgb: ``(height, width, 3)`` uint8 guide frame.
        radius: Box-filter radius in pixels.
        eps: Variance regularisation; larger values smooth more.

    Returns:
        The refined ``(height, width)`` uint8 alpha.

    Raises:
        ImportError: When cv2 (the ``ml`` extra) is not installed.
        ValueError: When the alpha and guide shapes disagree.
    """
    import cv2

    if alpha.ndim != 2 or rgb.ndim != 3 or alpha.shape != rgb.shape[:2]:
        msg = f"alpha shape {alpha.shape} does not match guide shape {rgb.shape}"
        raise ValueError(msg)
    if rgb.shape[2] != 3:
        msg = f"guide must have 3 colour channels, got {rgb.shape[2]}"
        raise ValueError(msg)

    guide = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    plane = alpha.astype(np.float32) / 255.0
    kernel = (2 * radius + 1, 2 * radius + 1)

    def box(values: NDArray[np.float32]) -> NDArray[np.float32]:
        """Box-filter one float plane with reflected borders (so edges do not darken).

        Args:
            values: Single-channel float32 plane.

        Returns:
            The box-filtered plane.
        """
        return cv2.boxFilter(values, -1, kernel, borderType=cv2.BORDER_REFLECT)

    mean_guide = box(guide)
    mean_alpha = box(plane)
    covariance = box(guide * plane) - mean_guide * mean_alpha
    variance = box(guide * guide) - mean_guide * mean_guide
    coeff = covariance / (variance + eps)
    offset = mean_alpha - coeff * mean_guide
    refined = box(coeff) * guide + box(offset)
    return np.clip(np.rint(refined * 255.0), 0, 255).astype(np.uint8)
