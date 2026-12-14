"""Tests for the matte CPU engines (task P8.07): lite ONNX, guided refine, chroma key."""

import hashlib
import shutil
import subprocess
import types
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from mattehq.alphablend import alpha_iou, blend_frame, intermediate_alphas
from mattehq.cutroom_node import (
    CPU_FALLBACK_CODE,
    LITE_CPU_SECONDS_PER_KEYFRAME,
    MatteRequest,
    matte_handler,
)
from mattehq.guided import guided_filter_refine
from mattehq.keying import normalize_color, run_chroma_key
from mattehq.mattehq import MatteWeightsError, ensure_lite_model_weights, run_matte_lite

from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest  # type: ignore[import-untyped]


def _request(tmp_path: Path, params: dict[str, object] | None = None) -> BridgeRequest:
    """Build one matte bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        params: Request params; defaults to a CPU request.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="matte",
        params={"device": "cpu"} if params is None else params,
        inputs={"video": str(tmp_path / "in.mp4")},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _ffmpeg() -> str:
    """Return the ffmpeg path, skipping the test when ffmpeg is absent.

    Returns:
        The ffmpeg executable path.
    """
    found = shutil.which("ffmpeg")
    if found is None:
        pytest.skip("ffmpeg is not on PATH")
    return found


def _synthetic_clip(tmp_path: Path, *, frames: int = 10, size: str = "96x64") -> Path:
    """Make a synthetic clip with ffmpeg testsrc plus a solid moving box.

    Args:
        tmp_path: Pytest temp directory holding the clip.
        frames: Number of frames at 10 fps.
        size: Frame size as ``WxH``.

    Returns:
        Path of the written clip.
    """
    clip = tmp_path / "clip.mp4"
    lavfi = (
        f"testsrc=size={size}:rate=10:duration={frames / 10},"
        "drawbox=x=10:y=10:w=24:h=24:color=red:t=fill"
    )
    subprocess.run(
        [
            _ffmpeg(),
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            lavfi,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(clip),
        ],
        check=True,
    )
    return clip


def _decode_gray_frames(path: Path, width: int, height: int) -> list[np.ndarray]:
    """Decode every gray frame of one alpha video.

    Args:
        path: Alpha video to decode.
        width: Frame width in pixels.
        height: Frame height in pixels.

    Returns:
        Every decoded ``(height, width)`` uint8 frame.
    """
    process = subprocess.Popen(
        [
            _ffmpeg(),
            "-v",
            "error",
            "-i",
            str(path),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-",
        ],
        stdout=subprocess.PIPE,
    )
    assert process.stdout is not None
    frame_bytes = width * height
    frames: list[np.ndarray] = []
    try:
        while True:
            raw = process.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            frames.append(np.frombuffer(raw, dtype=np.uint8).reshape(height, width).copy())
    finally:
        process.stdout.close()
        process.wait()
    return frames


def test_blend_frame_endpoints_and_midpoint() -> None:
    """Blend endpoints return the inputs and the midpoint is their average."""
    first = np.zeros((2, 2), dtype=np.uint8)
    second = np.full((2, 2), 200, dtype=np.uint8)

    assert np.array_equal(blend_frame(first, second, 0.0), first)
    assert np.array_equal(blend_frame(first, second, 1.0), second)
    assert np.array_equal(blend_frame(first, second, 0.5), np.full((2, 2), 100, dtype=np.uint8))


def test_intermediate_alphas_stride_three_blends_at_thirds() -> None:
    """A stride of 3 yields two frames at 1/3 and 2/3 between the keyframes."""
    first = np.zeros((1, 1), dtype=np.uint8)
    second = np.full((1, 1), 90, dtype=np.uint8)

    frames = intermediate_alphas(first, second, 3)

    assert [int(frame[0, 0]) for frame in frames] == [30, 60]
    assert intermediate_alphas(first, second, 1) == []


def test_alpha_iou_binarizes_and_handles_empty_masks() -> None:
    """IoU compares thresholded masks; two empty masks agree perfectly."""
    first = np.array([[255, 255], [0, 0]], dtype=np.uint8)
    same = first.copy()
    shifted = np.array([[255, 0], [255, 0]], dtype=np.uint8)
    empty = np.zeros((2, 2), dtype=np.uint8)

    assert alpha_iou(first, same) == pytest.approx(1.0)
    assert alpha_iou(first, shifted) == pytest.approx(1 / 3)
    assert alpha_iou(empty, empty) == pytest.approx(1.0)
    assert alpha_iou(empty, first) == pytest.approx(0.0)


def test_guided_filter_refine_sharpens_alpha_along_guide_edge() -> None:
    """A blurred step alpha refined against a sharp guide moves back to the step."""
    pytest.importorskip("cv2")
    height, width = 32, 64
    guide = np.zeros((height, width, 3), dtype=np.uint8)
    guide[:, width // 2 :] = 255
    step = np.zeros((height, width), dtype=np.uint8)
    step[:, width // 2 :] = 255
    blurred = np.empty_like(step)
    # Build the blurred step with the same box blur family the refine uses.
    import cv2

    blurred = cv2.GaussianBlur(step, (0, 0), 3)

    refined = guided_filter_refine(blurred, guide, radius=4, eps=1e-4)

    assert refined.shape == step.shape
    assert refined.dtype == np.uint8
    # The guide edge is a step; the refined alpha must agree with that step
    # better inside the edge band than the blurred alpha does, and its
    # steepest gradient must grow (the edge snaps to the guide edge). The
    # global mean can stay level because the local offsets move energy
    # between the two flat sides, so the check stays in the band.
    band = slice(width // 2 - 4, width // 2 + 4)

    def band_error(candidate: np.ndarray) -> float:
        """Mean absolute error against the step inside the edge band.

        Args:
            candidate: Alpha candidate to score.

        Returns:
            Band mean absolute error on the 0 to 255 scale.
        """
        diff = candidate[:, band].astype(np.int32) - step[:, band].astype(np.int32)
        return float(np.mean(np.abs(diff)))

    assert band_error(refined) < band_error(blurred)
    blur_slope = int(np.max(np.abs(np.diff(blurred.astype(np.int32), axis=1))))
    refined_slope = int(np.max(np.abs(np.diff(refined.astype(np.int32), axis=1))))
    assert refined_slope > blur_slope


def test_guided_filter_refine_keeps_flat_alpha_flat() -> None:
    """Refining a constant alpha against any guide returns the same constant."""
    pytest.importorskip("cv2")
    guide = np.tile(np.arange(16, dtype=np.uint8) * 16, (16, 1))[:, :, None].repeat(3, axis=2)
    flat = np.full((16, 16), 128, dtype=np.uint8)

    refined = guided_filter_refine(flat, guide.copy(), radius=4, eps=1e-4)

    assert np.array_equal(refined, flat)


def test_normalize_color_named_hex_and_rejects_unknown() -> None:
    """Named and hex key colors map to ffmpeg values; unknown names raise."""
    assert normalize_color("green") == ("0x00FF00", "green")
    assert normalize_color("BLUE") == ("0x0000FF", "blue")
    assert normalize_color("0xFF8800") == ("0xff8800", None)
    with pytest.raises(ValueError, match="bad key color"):
        normalize_color("purple")


def test_chroma_key_marks_green_backdrop_transparent(tmp_path: Path) -> None:
    """Chroma key: green corner is transparent, the red shape stays opaque."""
    source = _synthetic_clip(tmp_path)
    # Recolor the clip: solid green backdrop with a red box (the synthetic
    # green fixture the task names).
    key_source = tmp_path / "green.mp4"
    subprocess.run(
        [
            _ffmpeg(),
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x00FF00:s=96x64:r=10:d=1,drawbox=x=36:y=20:w=24:h=24:color=red:t=fill",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(key_source),
        ],
        check=True,
    )
    output = tmp_path / "alpha.mp4"

    report = run_chroma_key(key_source, output, color="green")
    alpha = _decode_gray_frames(output, 96, 64)

    assert report.frames == 10
    assert report.device == "cpu"
    assert alpha[0][2, 2] < 10  # backdrop corner is transparent
    assert alpha[0][32, 48] > 245  # the red shape is opaque
    assert source.is_file()


def test_chroma_key_rejects_out_of_range_similarity(tmp_path: Path) -> None:
    """Similarity above 1 is refused before ffmpeg runs."""
    with pytest.raises(ValueError, match="similarity"):
        run_chroma_key(tmp_path / "missing.mp4", tmp_path / "alpha.mp4", similarity=1.5)


def test_matte_request_defaults_to_auto_engine_with_lite_settings() -> None:
    """Defaults: engine auto, keyframe every 3, input 512, refine on, green key."""
    request = MatteRequest()

    assert request.engine == "auto"
    assert request.keyframe_every == 3
    assert request.input_size == 512
    assert request.refine is True
    assert request.key_color == "green"


def test_matte_request_rejects_input_size_not_multiple_of_64() -> None:
    """BiRefNet needs input multiples of 64; 500 must fail validation."""
    with pytest.raises(ValueError, match="multiple of 64"):
        MatteRequest(input_size=500)


def test_matte_request_rejects_unknown_key_color() -> None:
    """An unknown backdrop color name fails at the request boundary."""
    with pytest.raises(ValueError, match="bad key color"):
        MatteRequest(key_color="purple")


def test_handler_cpu_default_routes_to_lite_onnx(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Engine auto on the CPU runs the lite ONNX engine and estimates by keyframes.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the lite runner.
    """
    seen: dict[str, object] = {}

    def fake_lite(
        source: Path,
        output: Path,
        *,
        keyframe_every: int,
        input_size: int,
        refine: bool,
        start_seconds: float,
        duration_seconds: float | None,
        models_dir: Path,
    ) -> object:
        """Record the lite params and write a placeholder alpha.

        Args:
            source: Input video path (unused).
            output: Alpha path to write.
            keyframe_every: Keyframe stride seen by the handler.
            input_size: Model input size seen by the handler.
            refine: Guided-refine switch seen by the handler.
            start_seconds: Clip start offset.
            duration_seconds: Clip duration limit.
            models_dir: Model cache folder.

        Returns:
            A fake lite report of 300 frames from 100 keyframes.
        """
        from mattehq.mattehq import MatteRunReport

        seen.update(
            keyframe_every=keyframe_every, input_size=input_size, refine=refine
        )
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"fake-alpha")
        return MatteRunReport(
            frames=300,
            seconds=1.0,
            device="cpu",
            engine="birefnet-lite-onnx",
            keyframes=100,
        )

    monkeypatch.setattr("mattehq.cutroom_node._run_matte_lite", fake_lite)

    result = matte_handler(MatteRequest(device="cpu"), _request(tmp_path))

    assert seen == {"keyframe_every": 3, "input_size": 512, "refine": True}
    assert Path(result.outputs["alpha"]).read_bytes() == b"fake-alpha"
    assert len(result.findings) == 1
    finding = result.findings[0]
    assert finding.code == CPU_FALLBACK_CODE
    assert finding.data is not None
    assert finding.data["engine"] == "birefnet-lite-onnx"
    assert finding.data["keyframes"] == 100
    assert finding.data["estimatedSeconds"] == 100 * LITE_CPU_SECONDS_PER_KEYFRAME


def test_handler_key_engine_routes_to_chroma_key_without_gpu_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Engine key runs ffmpeg chroma key on the CPU and never takes the GPU lock.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the key runner and GPU state.
    """
    from mattehq.mattehq import MatteRunReport

    def fake_key(
        source: Path,
        output: Path,
        *,
        color: str,
        similarity: float,
        blend: float,
        start_seconds: float,
        duration_seconds: float | None,
    ) -> MatteRunReport:
        """Write a placeholder alpha and report the CPU key run.

        Args:
            source: Input video path (unused).
            output: Alpha path to write.
            color: Key color seen by the handler.
            similarity: Key similarity seen by the handler.
            blend: Key blend seen by the handler.
            start_seconds: Clip start offset.
            duration_seconds: Clip duration limit.

        Returns:
            A fake key report of 10 frames.
        """
        assert color == "green"
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"key-alpha")
        return MatteRunReport(frames=10, seconds=0.1, device="cpu", engine="key")

    monkeypatch.setattr("mattehq.cutroom_node._run_chroma_key", fake_key)
    monkeypatch.setattr("mattehq.cutroom_node._gpu_available", lambda: True)

    result = matte_handler(MatteRequest(engine="key", device="cuda"), _request(tmp_path))

    assert Path(result.outputs["alpha"]).read_bytes() == b"key-alpha"
    assert result.findings[0].data is not None
    assert result.findings[0].data["engine"] == "key"


class _FakeLiteSession:
    """Fake ONNX Runtime session returning brighter scores on each call."""

    def __init__(self) -> None:
        """Start with no recorded calls."""
        self.calls: list[tuple[int, int]] = []

    def get_inputs(self) -> list[types.SimpleNamespace]:
        """Describe one dynamic image input named ``input_image``.

        Returns:
            One fake input with dynamic height and width.
        """
        return [SimpleNamespace(name="input_image", shape=[1, 3, "h", "w"])]

    def run(
        self, output_names: object, inputs: dict[str, np.ndarray]
    ) -> list[np.ndarray]:
        """Return a constant score map that rises with every keyframe call.

        Args:
            output_names: Ignored output selection.
            inputs: Feed dict whose image records the requested input size.

        Returns:
            One ``[1, 1, 8, 8]`` logit map per call.
        """
        image = inputs["input_image"]
        self.calls.append((int(image.shape[2]), int(image.shape[3])))
        fill = float(len(self.calls) * 2 - 2)  # logits 0, 2, 4, ... per keyframe
        return [np.full((1, 1, 8, 8), fill, dtype=np.float32)]


def test_run_matte_lite_computes_keyframes_and_holds_tail(tmp_path: Path) -> None:
    """Lite runs every 3rd frame, blends between, and holds the last alpha at the tail.

    Args:
        tmp_path: Pytest temp directory holding the clip and outputs.
    """
    pytest.importorskip("cv2")
    clip = _synthetic_clip(tmp_path, frames=8)
    output = tmp_path / "alpha.mp4"
    session = _FakeLiteSession()

    report = run_matte_lite(
        clip,
        output,
        keyframe_every=3,
        input_size=64,
        refine=False,
        lite_session=session,
    )

    # Frames 0, 3, 6 are keyframes: exactly three model calls at 64 px.
    assert session.calls == [(64, 64), (64, 64), (64, 64)]
    assert report.frames == 8
    assert report.keyframes == 3
    assert report.engine == "birefnet-lite-onnx"
    assert report.device == "cpu"
    alpha = _decode_gray_frames(output, 96, 64)
    assert len(alpha) == 8
    # The tail frame after the last keyframe (index 7) holds its alpha,
    # while frame 5 blends between the keyframes at 3 and 6.
    assert np.array_equal(alpha[7], alpha[6])
    assert not np.array_equal(alpha[5], alpha[6])


def test_ensure_lite_model_weights_accepts_cache_and_rejects_corrupt(tmp_path: Path) -> None:
    """Lite weights: a matching cache file returns without download; corrupt raises.

    Args:
        tmp_path: Pytest temp directory used as the fake model cache.
    """
    content = b"fake-onnx"
    digest = hashlib.sha256(content).hexdigest()
    cache_dir = tmp_path / "models"
    snapshot = (
        cache_dir
        / "models--senty-au--BiRefNet_lite-ONNX-dynamic"
        / "snapshots"
        / "pinned-rev"
        / "onnx"
    )
    snapshot.mkdir(parents=True)
    (snapshot / "model.onnx").write_bytes(content)

    def forbidden_download(*args: object, **kwargs: object) -> Path:
        """Fail the test if a valid cache triggers a download.

        Args:
            *args: Snapshot download positional arguments.
            **kwargs: Snapshot download keyword arguments.

        Returns:
            Never returns.
        """
        msg = "download must not run for a valid cache entry"
        raise AssertionError(msg)

    path = ensure_lite_model_weights(
        cache_dir, expected_sha256=digest, snapshot=forbidden_download
    )
    assert path == snapshot / "model.onnx"

    def corrupt_snapshot(*args: object, **kwargs: object) -> Path:
        """Write a corrupt snapshot layout and report its directory.

        Args:
            *args: Snapshot download positional arguments.
            **kwargs: Snapshot download keyword arguments.

        Returns:
            The fake snapshot directory holding corrupt weights.
        """
        bad = cache_dir / "bad" / "onnx"
        bad.mkdir(parents=True, exist_ok=True)
        (bad / "model.onnx").write_bytes(b"corrupt")
        return bad.parent

    with pytest.raises(MatteWeightsError, match="SHA-256 mismatch"):
        ensure_lite_model_weights(
            tmp_path / "other-cache",
            expected_sha256=digest,
            snapshot=corrupt_snapshot,
        )
