"""Depth Anything V2 Small on ONNX Runtime, for depth stills (task P8.10).

The video engine (``vda-small``) stays the beat engine. For a still
behind a graphic block, a single-frame Depth Anything V2 Small
inference is far cheaper on the CPU than a video pass, and ONNX
Runtime runs it without the torch video stack. ``setup.sh`` exports
the ONNX file from the official Apache-2.0 checkpoint next to the VDA
cache (see :mod:`depth.export_onnx`); importing this module loads no
ML stack, because the session is created lazily inside
:func:`predict_depth`.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np

__all__ = [
    "DAV2_ONNX_PATH",
    "INPUT_SIZE",
    "normalise_depth",
    "predict_depth",
    "preprocess_image",
]

DAV2_ONNX_PATH: Path = (
    Path.home()
    / ".cache"
    / "cutwright"
    / "models"
    / "depth"
    / "checkpoints"
    / "depth_anything_v2_small.onnx"
)
"""Exported DAV2 Small ONNX file (setup.sh writes it next to the VDA weights)."""

INPUT_SIZE: int = 518
"""Network input size Depth Anything V2 Small was exported for."""

# ImageNet statistics the upstream DAV2 preprocessing normalises with.
_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

SessionFactory = Callable[[Path], Any]
"""Builds one ONNX Runtime session for a model path (the lazy ML boundary)."""


def _resize(image: np.ndarray[Any, Any], width: int, height: int) -> np.ndarray[Any, Any]:
    """Resize an HxW or HxWx3 array with PIL bilinear resampling.

    Args:
        image: Source image array.
        width: Target width in pixels.
        height: Target height in pixels.

    Returns:
        The resized array in the same layout as the input.
    """
    from PIL import Image

    if image.dtype == np.uint8:
        mode = "L" if image.ndim == 2 else "RGB"
        pil_image = Image.fromarray(image, mode=mode)
    else:
        # Float depth maps ride through PIL's float mode so negative or
        # over-255 values are never wrapped by a uint8 cast.
        pil_image = Image.fromarray(image.astype(np.float32), mode="F")
    resized = pil_image.resize((width, height), Image.BILINEAR)
    return np.asarray(resized)


def preprocess_image(image: np.ndarray[Any, Any]) -> np.ndarray[Any, Any]:
    """Turn one RGB still into the DAV2 network input tensor.

    Upstream resizes to 518x518, scales to 0..1 and normalises with
    the ImageNet mean and standard deviation, then moves the channel
    axis first. The result is a float32 ``(1, 3, 518, 518)`` array.

    Args:
        image: ``(height, width, 3)`` uint8 RGB still.

    Returns:
        The ``(1, 3, 518, 518)`` float32 network input.
    """
    resized = _resize(image, INPUT_SIZE, INPUT_SIZE).astype(np.float32) / 255.0
    normalised = (resized - _MEAN) / _STD
    return np.transpose(normalised, (2, 0, 1))[None, :, :, :].astype(np.float32)


def normalise_depth(depth: np.ndarray[Any, Any]) -> np.ndarray[Any, Any]:
    """Scale one float depth map to a uint8 0..255 greyscale image.

    A flat map (every value equal) stays flat black instead of dividing
    by a zero range.

    Args:
        depth: ``(height, width)`` float depth values.

    Returns:
        The ``(height, width)`` uint8 image.
    """
    low = float(depth.min())
    high = float(depth.max())
    if high <= low:
        return np.zeros(depth.shape, dtype=np.uint8)
    scaled = (depth - low) * (255.0 / (high - low))
    return scaled.astype(np.uint8)


def _default_session_factory(onnx_path: Path) -> Any:
    """Create one CPU ONNX Runtime session (the lazy ML import).

    Args:
        onnx_path: Exported DAV2 Small ONNX file.

    Returns:
        An ONNX Runtime inference session pinned to the CPU provider.
    """
    import onnxruntime

    return onnxruntime.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])


def predict_depth(
    image: np.ndarray[Any, Any],
    onnx_path: Path,
    *,
    session_factory: SessionFactory | None = None,
) -> np.ndarray[Any, Any]:
    """Infer one depth map for a still and resize it back to the still size.

    Args:
        image: ``(height, width, 3)`` uint8 RGB still.
        onnx_path: Exported DAV2 Small ONNX file.
        session_factory: Session builder, overridable in tests so no
            ONNX Runtime install is needed to pin the wiring.

    Returns:
        The ``(height, width)`` float32 depth map at the still's size.
    """
    height, width = int(image.shape[0]), int(image.shape[1])
    make_session = session_factory if session_factory is not None else _default_session_factory
    session = make_session(onnx_path)
    input_name = str(session.get_inputs()[0].name)
    output_name = str(session.get_outputs()[0].name)
    tensor = preprocess_image(image)
    outputs = session.run([output_name], {input_name: tensor})
    raw_depth = np.asarray(outputs[0], dtype=np.float32)
    # Upstream DepthAnythingV2.forward squeezes the channel before export.
    # Remove only the leading axes so both forms keep the complete depth map.
    if raw_depth.ndim == 3 and raw_depth.shape[0] == 1:
        depth = raw_depth.squeeze(axis=0)
    elif raw_depth.ndim == 4 and raw_depth.shape[0] == 1 and raw_depth.shape[1] == 1:
        depth = raw_depth.squeeze(axis=(0, 1))
    else:
        msg = f"DAV2 ONNX output must be (1, H, W) or (1, 1, H, W), got shape {raw_depth.shape}"
        raise ValueError(msg)
    resized = _resize(depth, width, height).astype(np.float32)
    return resized
