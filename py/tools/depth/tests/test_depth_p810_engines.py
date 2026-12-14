"""Tests for task P8.10: CPU depth engines, cue ranges and long-beat warnings."""

import hashlib
import json
from pathlib import Path

import pytest
from depth.cutroom_node import (
    BEAT_MAX_RES,
    LONG_BEAT_CODE,
    SETUP_MISSING_CODE,
    CueRange,
    DepthRequest,
    DepthRunReport,
    beat_cost_estimate,
    depth_handler,
)
from pydantic import ValidationError


def _request(tmp_path: Path, params: DepthRequest) -> object:
    """Build a depth bridge request carrying the given typed params.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        params: Depth params under test.

    Returns:
        A BridgeRequest with one video input.
    """
    from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest

    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="depth",
        params=params.model_dump(by_alias=True),
        inputs={"video": str(tmp_path / "clip.mp4")},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _fake_setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Point the handler at a fake VDA clone and checkpoint.

    Args:
        tmp_path: Pytest temp directory for the fake setup.
        monkeypatch: Pytest fixture for patching the setup paths.
    """
    vda_dir = tmp_path / "vda"
    vda_dir.mkdir(parents=True, exist_ok=True)
    (vda_dir / "run.py").write_text("# fake upstream run.py\n", encoding="utf-8")
    checkpoint = tmp_path / "video_depth_anything_vits.pth"
    checkpoint.write_bytes(b"fake-checkpoint")
    monkeypatch.setattr("depth.cutroom_node.VDA_DIR", vda_dir)
    monkeypatch.setattr("depth.cutroom_node.CHECKPOINT_PATH", checkpoint)
    monkeypatch.setattr(
        "depth.cutroom_node.EXPECTED_CHECKPOINT_SHA256",
        hashlib.sha256(b"fake-checkpoint").hexdigest(),
    )


def _fake_run_depth(
    source: Path,
    output_dir: Path,
    *,
    max_res: int,
    grayscale: bool,
    device: str,
    vda_dir: Path,
    checkpoint_path: Path,
) -> DepthRunReport:
    """Fake the upstream run and record the max_res it was asked for.

    Args:
        source: Trimmed clip the handler made for one cue range.
        output_dir: Folder to write the fake videos into.
        max_res: Long-side cap the handler passed (recorded on the report name).
        grayscale: Unused by the fake.
        device: Unused by the fake.
        vda_dir: Unused by the fake.
        checkpoint_path: Unused by the fake.

    Returns:
        A report whose depth path names the requested max_res.
    """
    output_dir.mkdir(parents=True, exist_ok=True)
    depth_out = output_dir / f"{source.stem}_vis.mp4"
    source_out = output_dir / f"{source.stem}_src.mp4"
    depth_out.write_bytes(f"maxres={max_res}".encode())
    source_out.write_bytes(b"fake-source")
    return DepthRunReport(depth_path=depth_out, source_path=source_out, frames=90)


def _fake_trim(
    source: Path, out: Path, *, start_frame: int, frame_count: int, fps: float
) -> Path:
    """Fake the ffmpeg trim: write a placeholder clip and record the range.

    Args:
        source: Input video (unused by the fake).
        out: Trimmed clip path to write.
        start_frame: First source frame of the range.
        frame_count: Frames in the range.
        fps: Clip frame rate.

    Returns:
        The trimmed clip path it wrote.
    """
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(f"range={start_frame}+{frame_count}@{fps}".encode())
    return out


def test_dav2_preprocess_and_normalise_are_pure() -> None:
    """Preprocess makes a (1,3,518,518) float tensor; normalise spans 0..255."""
    import numpy as np
    from depth.dav2_onnx import normalise_depth, predict_depth, preprocess_image

    image = np.zeros((20, 30, 3), dtype=np.uint8)
    image[:, :, 0] = 255
    tensor = preprocess_image(image)
    assert tensor.shape == (1, 3, 518, 518)
    assert tensor.dtype == np.float32

    flat = normalise_depth(np.ones((4, 4), dtype=np.float32))
    assert flat.max() == 0
    ramp = normalise_depth(np.array([[0.0, 5.0], [10.0, 2.5]], dtype=np.float32))
    assert (int(ramp.min()), int(ramp.max())) == (0, 255)

    class FakeInput:
        """One fake ONNX input descriptor."""

        name = "image"

    class FakeOutput:
        """One fake ONNX output descriptor."""

        name = "depth"

    class FakeSession:
        """Fake ONNX session returning a fixed depth ramp."""

        def get_inputs(self) -> list[FakeInput]:
            """Return the one fake input.

            Returns:
                The input descriptors.
            """
            return [FakeInput()]

        def get_outputs(self) -> list[FakeOutput]:
            """Return the one fake output.

            Returns:
                The output descriptors.
            """
            return [FakeOutput()]

        def run(self, outputs: list[str], inputs: dict[str, object]) -> list[object]:
            """Return a fixed (1,1,518,518) depth map.

            Args:
                outputs: Requested output names.
                inputs: Fed input tensors.

            Returns:
                The fixed depth map wrapped like ONNX Runtime.
            """
            assert outputs == ["depth"]
            assert list(inputs) == ["image"]
            return [np.ones((1, 1, 518, 518), dtype=np.float32)]

    depth = predict_depth(image, Path("unused.onnx"), session_factory=lambda _p: FakeSession())
    assert depth.shape == (20, 30)


def test_depth_request_defaults_to_vda_small_beats() -> None:
    """The default engine is vda-small, with no cue ranges."""
    params = DepthRequest()

    assert params.engine == "vda-small"
    assert params.cue_ranges == []


def test_depth_request_rejects_an_unknown_engine() -> None:
    """Only the two P8.10 depth engines are accepted."""
    with pytest.raises(ValidationError):
        DepthRequest(engine="dav2-large-onnx")  # type: ignore[arg-type]


def test_cue_range_must_end_after_it_starts() -> None:
    """An empty or reversed cue range is refused at the boundary."""
    with pytest.raises(ValidationError):
        CueRange(start_frame=90, end_frame=90)
    ok = CueRange.model_validate({"startFrame": 10, "endFrame": 40})
    assert (ok.start_frame, ok.end_frame) == (10, 40)


def test_beat_cost_estimate_falls_back_to_the_planning_rate(tmp_path: Path) -> None:
    """Without a bench file, the estimate uses the labelled planning rate."""
    seconds, source = beat_cost_estimate(90, "vda-small", None)

    assert seconds == pytest.approx(90 * 2.0)
    assert source == "planning-estimate"


def test_beat_cost_estimate_reads_the_bench_file(tmp_path: Path) -> None:
    """A bench entry with frames and wall time sets the per-frame cost."""
    bench_dir = tmp_path / "bench"
    bench_dir.mkdir()
    (bench_dir / "host.json").write_text(
        json.dumps(
            {
                "host": "host",
                "entries": [
                    {
                        "node": "depth",
                        "engine": "vda-small",
                        "frames": 300,
                        "wallTimeSeconds": 60.0,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    seconds, source = beat_cost_estimate(90, "vda-small", bench_dir)

    assert seconds == pytest.approx(18.0)
    assert source == "bench"


def test_long_beat_warns_with_the_cost_estimate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cue range over 4 s earns one CR-W2110 warning carrying the estimate.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the runner and trimmer.
    """
    _fake_setup(tmp_path, monkeypatch)
    monkeypatch.setattr("depth.cutroom_node._run_depth", _fake_run_depth)
    monkeypatch.setattr("depth.cutroom_node._trim_clip", _fake_trim)
    params = DepthRequest(
        device="cpu", fps=30.0, cue_ranges=[CueRange(start_frame=0, end_frame=180)]
    )

    result = depth_handler(params, _request(tmp_path, params))  # type: ignore[arg-type]

    assert [finding.code for finding in result.findings] == [
        LONG_BEAT_CODE,
        "CR-I2110",
    ]
    warning = result.findings[0]
    assert warning.data is not None
    assert warning.data["rangeFrames"] == 180
    assert warning.data["estimatedSeconds"] == pytest.approx(180 * 2.0)
    assert "4" in warning.message


def test_short_beat_does_not_warn_and_runs_at_max_res_720(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A 3 s beat runs vda-small at max_res 720 with no long-beat warning.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the runner and trimmer.
    """
    _fake_setup(tmp_path, monkeypatch)
    monkeypatch.setattr("depth.cutroom_node._run_depth", _fake_run_depth)
    monkeypatch.setattr("depth.cutroom_node._trim_clip", _fake_trim)
    params = DepthRequest(
        device="cpu",
        fps=30.0,
        cue_ranges=[CueRange(start_frame=30, end_frame=120)],
    )

    result = depth_handler(params, _request(tmp_path, params))  # type: ignore[arg-type]

    assert LONG_BEAT_CODE not in [finding.code for finding in result.findings]
    assert result.outputs.keys() == {"depth_0", "source_0"}
    assert Path(result.outputs["depth_0"]).read_bytes() == f"maxres={BEAT_MAX_RES}".encode()


def test_dav2_stills_engine_writes_one_depth_png_per_range(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The dav2-small-onnx engine runs one still per cue range, not a video.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the ONNX runner and still grabber.
    """
    onnx_path = tmp_path / "depth_anything_v2_small.onnx"
    onnx_path.write_bytes(b"fake-onnx")
    monkeypatch.setattr("depth.cutroom_node.DAV2_ONNX_PATH", onnx_path)
    seen_frames: list[int] = []

    def fake_still(source: Path, frame: int, fps: float, out: Path) -> Path:
        """Record the frame grabbed and write a placeholder still.

        Args:
            source: Input video (unused by the fake).
            frame: Source frame to grab.
            fps: Clip frame rate.
            out: Still path to write.

        Returns:
            The still path it wrote.
        """
        seen_frames.append(frame)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(b"still")
        return out

    def fake_predict(still: Path, out: Path, onnx: Path) -> Path:
        """Write a placeholder depth PNG for one still.

        Args:
            still: Grabbed still (unused by the fake).
            out: Depth PNG path to write.
            onnx: ONNX model path (unused by the fake).

        Returns:
            The depth PNG path it wrote.
        """
        out.write_bytes(b"depth-png")
        return out

    monkeypatch.setattr("depth.cutroom_node._extract_still", fake_still)
    monkeypatch.setattr("depth.cutroom_node._run_dav2_still", fake_predict)
    params = DepthRequest(
        engine="dav2-small-onnx",
        device="cpu",
        fps=30.0,
        cue_ranges=[
            CueRange(start_frame=0, end_frame=90),
            CueRange(start_frame=300, end_frame=390),
        ],
    )

    result = depth_handler(params, _request(tmp_path, params))  # type: ignore[arg-type]

    assert seen_frames == [45, 345]
    assert result.outputs.keys() == {"still_0", "still_1"}
    assert Path(result.outputs["still_1"]).read_bytes() == b"depth-png"


def test_dav2_stills_engine_reports_missing_onnx(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A missing dav2 ONNX file is a setup error naming the setup script.

    Args:
        tmp_path: Pytest temp directory for the request.
        monkeypatch: Pytest fixture for pointing at a missing ONNX file.
    """
    monkeypatch.setattr(
        "depth.cutroom_node.DAV2_ONNX_PATH", tmp_path / "missing.onnx"
    )
    params = DepthRequest(engine="dav2-small-onnx", device="cpu")

    result = depth_handler(params, _request(tmp_path, params))  # type: ignore[arg-type]

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [SETUP_MISSING_CODE]
    assert "depth/setup.sh" in result.findings[0].hint
