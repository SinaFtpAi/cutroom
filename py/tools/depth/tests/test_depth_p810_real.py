"""Exercise the real P8.10 CPU engines on a three-second synthetic beat."""

import os
import shutil
import subprocess
from importlib.util import find_spec
from pathlib import Path
from time import perf_counter

import pytest
from depth.cutwright_node import DepthRequest, depth_handler
from depth.dav2_onnx import DAV2_ONNX_PATH
from depth.depth import CHECKPOINT_PATH, VDA_DIR, probe_fps, probe_frame_count

from cutwright_py.protocol import PROTOCOL_VERSION, BridgeRequest

pytestmark = [
    pytest.mark.real,
    pytest.mark.skipif(
        os.environ.get("CUTWRIGHT_P810_REAL") != "1",
        reason="Opt in with CUTWRIGHT_P810_REAL=1 under the Cutwright heavy lock and a memory cap",
    ),
]

# A low frame rate exercises both directions of tracking within a small CPU budget.
FPS = 4
FRAME_COUNT = 3 * FPS
WIDTH = 120
HEIGHT = 120


@pytest.fixture
def synthetic_beat(tmp_path: Path) -> Path:
    """Build a three-second clip with a distinct foreground for the SAM prompt."""
    if not all(shutil.which(tool) for tool in ("ffmpeg", "ffprobe")):
        pytest.skip("ffmpeg and ffprobe are required")
    clip = tmp_path / "beat.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size={WIDTH}x{HEIGHT}:rate={FPS}:duration=3",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            str(clip),
        ],
        check=True,
        capture_output=True,
        timeout=30,
    )
    assert probe_fps(clip) == FPS
    assert probe_frame_count(clip) == FRAME_COUNT
    return clip


def _request(clip: Path, operation: str) -> BridgeRequest:
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation=operation,
        params={},
        inputs={"video": str(clip)},
        out_dir=str(clip.parent / "out"),
        tmp_dir=str(clip.parent / "staging"),
    )


def test_dav2_cpu_still(synthetic_beat: Path) -> None:
    """Extract the real midpoint still and run the cached DAV2 model on CPU."""
    if not DAV2_ONNX_PATH.is_file() or find_spec("onnxruntime") is None:
        pytest.skip("DAV2 ONNX export and onnxruntime are required")
    from PIL import Image

    params = DepthRequest(
        engine="dav2-small-onnx",
        device="cpu",
        cueRanges=[{"startFrame": 0, "endFrame": FRAME_COUNT}],
    )
    started = perf_counter()
    result = depth_handler(params, _request(synthetic_beat, "depth"))
    print(f"DAV2 still handler: {perf_counter() - started:.3f} s")
    assert "still_0" in result.outputs, result.findings
    with Image.open(result.outputs["still_0"]) as depth:
        assert depth.size == (WIDTH, HEIGHT)
        assert depth.mode == "L"
        low, high = depth.getextrema()
        assert low == 0 and high >= 254


def test_vda_cpu_beat(synthetic_beat: Path) -> None:
    """Trim a beat and run the real VDA model on CPU for all twelve frames."""
    if not (VDA_DIR / "run.py").is_file() or not CHECKPOINT_PATH.is_file():
        pytest.skip("VDA clone and Small checkpoint are required")
    if find_spec("torch") is None or find_spec("cv2") is None:
        pytest.skip("VDA ML dependencies are required")
    params = DepthRequest(
        device="cpu",
        cueRanges=[{"startFrame": 0, "endFrame": FRAME_COUNT}],
    )
    started = perf_counter()
    result = depth_handler(params, _request(synthetic_beat, "depth"))
    print(f"VDA beat handler: {perf_counter() - started:.3f} s")
    assert set(result.outputs) == {"depth_0", "source_0"}, result.findings
    for path in result.outputs.values():
        video = Path(path)
        assert probe_fps(video) == FPS
        assert probe_frame_count(video) == FRAME_COUNT


def test_sam_tiny_cpu_beat(synthetic_beat: Path) -> None:
    """Trim a beat, track from its midpoint and encode the real CPU masks."""
    from segment.cutwright_node import TrackRequest, track_handler
    from segment.segment import SAM2_DIR, TINY_CHECKPOINT_PATH

    if not (SAM2_DIR / "sam2" / "build_sam.py").is_file() or not TINY_CHECKPOINT_PATH.is_file():
        pytest.skip("SAM 2 clone and Tiny checkpoint are required")
    if find_spec("torch") is None or find_spec("hydra") is None:
        pytest.skip("SAM 2 ML dependencies are required")
    params = TrackRequest(
        device="cpu",
        frame=FRAME_COUNT // 2,
        points=[{"x": 48, "y": 30}],
        cueRanges=[{"startFrame": 0, "endFrame": FRAME_COUNT}],
    )
    started = perf_counter()
    result = track_handler(params, _request(synthetic_beat, "track"))
    print(f"SAM Tiny beat handler: {perf_counter() - started:.3f} s")
    assert "mask_0" in result.outputs, result.findings
    mask = Path(result.outputs["mask_0"])
    assert probe_fps(mask) == FPS
    assert probe_frame_count(mask) == FRAME_COUNT
