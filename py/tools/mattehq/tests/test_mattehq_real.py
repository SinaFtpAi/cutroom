r"""Real-world matte check (task P2.10 Done-when): 300 frames against stored alpha.

Env-guarded, so the normal unit suite never touches a GPU, a model
download, or real footage. Set both variables and install the ``ml``
extra in this tool's project (or run under a Python that already has
torch, transformers, and opencv), then run just this file:

    CUTROOM_REAL_MATTE_SOURCE=/path/to/reel15-source.mp4 \\
    CUTROOM_REAL_MATTE_STORED_ALPHA=/path/to/stored-alpha.mp4 \\
    pytest py/tools/mattehq/tests/test_mattehq_real.py -q

The first 300 frames (10 s at 30 fps) of the source are matted through
the real bridge handler; the result is compared frame by frame with the
first 300 stored-alpha frames, scaled to the stored size. Pass is
PSNR >= 40 dB. The stored alpha must start at the same source frame,
which the caller guarantees by picking the pair.
"""

import math
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from mattehq.cutroom_node import MatteRequest, matte_handler
from mattehq.mattehq import probe
from numpy.typing import NDArray

from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest  # type: ignore[import-untyped]

FRAMES_TO_COMPARE: int = 300
"""Frames of the Done-when check: 10 seconds at 30 fps."""

PSNR_FLOOR_DB: float = 40.0
"""Minimum PSNR against the stored alpha, from the task Done-when."""

_SCALE = "scale={width}:{height}"
_GFM = float(np.iinfo(np.uint8).max) ** 2


def _decode_gray(
    path: Path, width: int, height: int, count: int, scale: bool
) -> list[NDArray[Any]]:
    """Decode the first ``count`` gray frames of one video.

    Args:
        path: Video to decode.
        width: Output frame width in pixels.
        height: Output frame height in pixels.
        count: Maximum frames to read.
        scale: Scale to the output size while decoding (ffmpeg filter).

    Returns:
        Up to ``count`` ``(height, width)`` uint8 frames.

    Raises:
        RuntimeError: When ffmpeg is missing or fails.
    """
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        msg = "ffmpeg is not on PATH"
        raise RuntimeError(msg)
    command = [ffmpeg, "-v", "error", "-i", str(path)]
    if scale:
        command += ["-vf", _SCALE.format(width=width, height=height)]
    command += ["-f", "rawvideo", "-pix_fmt", "gray", "-"]
    process = subprocess.Popen(command, stdout=subprocess.PIPE)
    if process.stdout is None:
        msg = "ffmpeg did not open a pipe"
        raise RuntimeError(msg)
    frame_bytes = width * height
    frames: list[NDArray[Any]] = []
    try:
        while len(frames) < count:
            raw = process.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            frames.append(np.frombuffer(raw, dtype=np.uint8).reshape(height, width).copy())
    finally:
        process.stdout.close()
        process.wait()
    return frames


def _psnr_db(reference: list[NDArray[Any]], candidate: list[NDArray[Any]]) -> float:
    """Mean PSNR over paired frames in decibels (infinity when identical).

    Args:
        reference: Stored-alpha frames.
        candidate: Freshly matted frames, same size and order.

    Returns:
        PSNR over all pixel pairs of all frames.
    """
    squared_error_total = 0.0
    pixels = 0
    for ref_frame, cand_frame in zip(reference, candidate, strict=True):
        diff = ref_frame.astype(np.float64) - cand_frame.astype(np.float64)
        squared_error_total += float(np.sum(diff * diff))
        pixels += int(diff.size)
    mse = squared_error_total / pixels
    if mse == 0.0:
        return math.inf
    return 10.0 * math.log10(_GFM / mse)


def test_300_frame_matte_matches_the_stored_alpha(tmp_path: Path) -> None:
    """Matte 300 real frames and require PSNR >= 40 dB against the stored alpha.

    Args:
        tmp_path: Pytest temp directory for the handler out and tmp folders.
    """
    source_value = os.environ.get("CUTROOM_REAL_MATTE_SOURCE", "")
    stored_value = os.environ.get("CUTROOM_REAL_MATTE_STORED_ALPHA", "")
    if not source_value or not stored_value:
        pytest.skip(
            "set CUTROOM_REAL_MATTE_SOURCE and CUTROOM_REAL_MATTE_STORED_ALPHA "
            "to the reel 15 source and its stored alpha to run this check"
        )
    pytest.importorskip("torch", reason="the ml extra is not installed in this venv")
    pytest.importorskip("transformers", reason="the ml extra is not installed in this venv")
    pytest.importorskip("cv2", reason="the ml extra is not installed in this venv")

    source = Path(source_value)
    stored = Path(stored_value)
    request = BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="matte",
        params={"engine": "birefnet", "device": "auto", "durationSeconds": 10.0},
        inputs={"video": str(source)},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )
    # The stored alpha was produced by the full BiRefNet engine, so name
    # that engine explicitly: engine auto on a CPU-only machine would route
    # to the lite engine and silently change the reference PSNR >= 40 dB
    # is measured against.
    result = matte_handler(
        MatteRequest(engine="birefnet", device="auto", duration_seconds=10.0), request
    )
    assert result.outputs, f"matte failed: {[f.code for f in result.findings]}"
    fresh_alpha = Path(result.outputs["alpha"])

    stored_info = probe(stored)
    stored_frames = _decode_gray(
        stored, stored_info.width, stored_info.height, FRAMES_TO_COMPARE, scale=False
    )
    fresh_frames = _decode_gray(
        fresh_alpha, stored_info.width, stored_info.height, FRAMES_TO_COMPARE, scale=True
    )
    assert len(fresh_frames) == FRAMES_TO_COMPARE
    assert len(stored_frames) == FRAMES_TO_COMPARE
    psnr = _psnr_db(stored_frames, fresh_frames)
    # TODO(#P2.10|lead-b): pin the exact stored-alpha derivation for reel 15;
    # fix when the P4 matte gate (P4.08) runs the @real check.
    assert psnr >= PSNR_FLOOR_DB, f"300-frame matte PSNR {psnr:.2f} dB is below {PSNR_FLOOR_DB} dB"


LITE_IOU_FLOOR: float = 0.95
"""Minimum lite-vs-full alpha IoU (task P8.07 Done-when), mean over samples."""

LITE_SAMPLES: int = 20
"""Sampled frames of the lite-vs-full IoU check (task P8.07)."""


def test_lite_alpha_matches_full_birefnet_on_20_sampled_frames(tmp_path: Path) -> None:
    """Lite ONNX alpha agrees with full BiRefNet at IoU >= 0.95 (task P8.07).

    Env-guarded like the stored-alpha check above: set
    ``CUTROOM_REAL_MATTE_SOURCE`` to a reel 15 source clip and install the
    ``ml`` extra. Both engines matte the same span (20 sampled frames,
    evenly spread); the lite engine runs its real settings (512 px,
    keyframe every 3, guided refine on) on the CPU, the full engine runs
    per frame on the CPU as the reference.

    Args:
        tmp_path: Pytest temp directory for the two alpha outputs.
    """
    source_value = os.environ.get("CUTROOM_REAL_MATTE_SOURCE", "")
    if not source_value:
        pytest.skip(
            "set CUTROOM_REAL_MATTE_SOURCE to the reel 15 source to run the lite IoU check"
        )
    pytest.importorskip("torch", reason="the ml extra is not installed in this venv")
    pytest.importorskip("transformers", reason="the ml extra is not installed in this venv")
    pytest.importorskip("onnxruntime", reason="the ml extra is not installed in this venv")
    pytest.importorskip("cv2", reason="the ml extra is not installed in this venv")

    from mattehq.alphablend import alpha_iou
    from mattehq.mattehq import run_matte, run_matte_lite

    source = Path(source_value)
    info = probe(source)
    span_seconds = LITE_SAMPLES / float(info.fps) + 1.0
    full_alpha = tmp_path / "full-alpha.mp4"
    lite_alpha = tmp_path / "lite-alpha.mp4"
    def quiet(_message: str) -> None:
        """Discard runner progress lines inside the real check.

        Args:
            _message: Progress line from the matte runner.
        """

    run_matte(source, full_alpha, device="cpu", duration_seconds=span_seconds, log=quiet)
    run_matte_lite(source, lite_alpha, duration_seconds=span_seconds, log=quiet)

    full_frames = _decode_gray(full_alpha, info.width, info.height, 10**9, scale=False)
    lite_frames = _decode_gray(lite_alpha, info.width, info.height, 10**9, scale=False)
    assert len(lite_frames) == len(full_frames) >= LITE_SAMPLES
    # 20 evenly spread sample indices across the compared span.
    last = len(full_frames) - 1
    indices = [round(i * last / (LITE_SAMPLES - 1)) for i in range(LITE_SAMPLES)]
    mean_iou = sum(alpha_iou(full_frames[i], lite_frames[i]) for i in indices) / LITE_SAMPLES
    assert mean_iou >= LITE_IOU_FLOOR, (
        f"lite-vs-full alpha IoU {mean_iou:.3f} is below {LITE_IOU_FLOOR} "
        f"over {LITE_SAMPLES} sampled frames"
    )


def test_real_check_is_env_guarded() -> None:
    """Skip cleanly when the real-source env vars are unset.

    Calling the check without CUTROOM_REAL_MATTE_SOURCE must skip, not
    fail, so plain `pytest` stays green on machines without the footage.
    """
    if os.environ.get("CUTROOM_REAL_MATTE_SOURCE"):
        pytest.skip("env vars are set; the guarded path is covered by the main test")
    tmp = Path(os.environ.get("TMPDIR", "/tmp")) / "cutroom-real-guard"
    tmp.mkdir(parents=True, exist_ok=True)
    with pytest.raises(pytest.skip.Exception):
        test_300_frame_matte_matches_the_stored_alpha(tmp)
