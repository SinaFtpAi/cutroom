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
    # Pin the bench away: handler estimates must read as planning rates
    # on every machine, whatever bench/<host>.json exists here.
    monkeypatch.setattr("depth.cutroom_node.find_bench_dir", lambda: None)
    monkeypatch.delenv("CUTROOM_BENCH_DIR", raising=False)
    monkeypatch.chdir(tmp_path)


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
            """Return the real model's 3D (1,518,518) depth map.

            Upstream ``DepthAnythingV2.forward`` ends ``depth.squeeze(1)``
            on a (B,1,H,W) head, so the exported ONNX output is 3D; the
            fake mirrors that shape exactly (a 4D fake masked the bug).

            Args:
                outputs: Requested output names.
                inputs: Fed input tensors.

            Returns:
                The fixed depth ramp wrapped like ONNX Runtime.
            """
            assert outputs == ["depth"]
            assert list(inputs) == ["image"]
            ramp = np.linspace(0.0, 1.0, 518 * 518, dtype=np.float32).reshape(1, 518, 518)
            return [ramp]

    full_size = np.zeros((518, 518, 3), dtype=np.uint8)
    depth = predict_depth(full_size, Path("unused.onnx"), session_factory=lambda _p: FakeSession())
    assert depth.shape == (518, 518)
    np.testing.assert_array_equal(
        depth.ravel(), np.linspace(0.0, 1.0, 518 * 518, dtype=np.float32)
    )


def test_predict_depth_accepts_legacy_4d_and_rejects_other_ranks() -> None:
    """A (1,1,H,W) output still reads; any other rank or batch refuses."""
    import numpy as np
    from depth.dav2_onnx import predict_depth

    image = np.zeros((20, 30, 3), dtype=np.uint8)

    def make_session(output: np.ndarray) -> object:
        """Build a fake session returning one fixed output array.

        Args:
            output: Array the fake session returns.

        Returns:
            The fake session.
        """

        class FakeInput:
            """One fake ONNX input descriptor."""

            name = "image"

        class FakeOutput:
            """One fake ONNX output descriptor."""

            name = "depth"

        class FakeSession:
            """Fake ONNX session returning the fixed output."""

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
                """Return the fixed output.

                Args:
                    outputs: Requested output names.
                    inputs: Fed input tensors.

                Returns:
                    The fixed output wrapped like ONNX Runtime.
                """
                return [output]

        return FakeSession()

    legacy = predict_depth(
        image,
        Path("unused.onnx"),
        session_factory=lambda _p: make_session(np.ones((1, 1, 518, 518), dtype=np.float32)),
    )
    assert legacy.shape == (20, 30)

    for bad in (
        np.ones((518, 518), dtype=np.float32),
        np.ones((2, 518, 518), dtype=np.float32),
        np.ones((1, 2, 518, 518), dtype=np.float32),
        np.ones((1, 1, 1, 518, 518), dtype=np.float32),
    ):
        with pytest.raises(ValueError, match="DAV2 ONNX output"):
            predict_depth(
                image, Path("unused.onnx"), session_factory=lambda _p, bad=bad: make_session(bad)
            )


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


def _write_bench(bench_dir: Path, report: object) -> None:
    """Write one bench report JSON into a bench folder.

    Args:
        bench_dir: Bench folder to write into.
        report: Report document to serialize.
    """
    bench_dir.mkdir(parents=True, exist_ok=True)
    (bench_dir / "host.json").write_text(json.dumps(report), encoding="utf-8")


def test_beat_cost_estimate_reads_the_bench_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A canonical CPU bench entry prices per input frame for this host."""
    monkeypatch.setattr("depth.cutroom_node._bench_host_key", lambda: "test-host")
    bench_dir = tmp_path / "bench"
    _write_bench(
        bench_dir,
        {
            "host": "test-host",
            "entries": [
                {
                    "node": "depth",
                    "engine": "vda-small",
                    "device": "cpu",
                    "qualityPass": True,
                    "inputFrames": 300,
                    "wallTimeSeconds": 60.0,
                }
            ],
        },
    )

    seconds, source = beat_cost_estimate(90, "vda-small", bench_dir)

    assert seconds == pytest.approx(18.0)
    assert source == "bench"


@pytest.mark.parametrize(
    "entry",
    [
        # GPU timing must never price a CPU estimate.
        {"device": "cuda", "qualityPass": True, "inputFrames": 300, "wallTimeSeconds": 60.0},
        # A failed quality check never prices either.
        {"device": "cpu", "qualityPass": False, "inputFrames": 300, "wallTimeSeconds": 60.0},
        # The legacy invented field name does not exist in the schema.
        {"device": "cpu", "qualityPass": True, "frames": 300, "wallTimeSeconds": 60.0},
        # Booleans, zero and negative timings are not measurements.
        {"device": "cpu", "qualityPass": True, "inputFrames": True, "wallTimeSeconds": 60.0},
        {"device": "cpu", "qualityPass": True, "inputFrames": 300, "wallTimeSeconds": True},
        {"device": "cpu", "qualityPass": True, "inputFrames": 0, "wallTimeSeconds": 60.0},
        {"device": "cpu", "qualityPass": True, "inputFrames": 300, "wallTimeSeconds": -1.0},
        {"device": "cpu", "qualityPass": True, "inputFrames": 300, "wallTimeSeconds": float("inf")},
    ],
)
def test_beat_cost_estimate_rejects_unusable_bench_entries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, entry: dict[str, object]
) -> None:
    """Every non-canonical bench entry falls back to the planning rate.

    Args:
        tmp_path: Pytest temp directory for the bench folder.
        monkeypatch: Pytest fixture pinning this host's bench key.
        entry: Bench entry fields under test.
    """
    monkeypatch.setattr("depth.cutroom_node._bench_host_key", lambda: "test-host")
    bench_dir = tmp_path / "bench"
    _write_bench(
        bench_dir,
        {
            "host": "test-host",
            "entries": [{"node": "depth", "engine": "vda-small", **entry}],
        },
    )

    seconds, source = beat_cost_estimate(90, "vda-small", bench_dir)

    assert seconds == pytest.approx(90 * 2.0)
    assert source == "planning-estimate"


def test_beat_cost_estimate_ignores_another_hosts_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A report measured on another host never prices this host's beats."""
    monkeypatch.setattr("depth.cutroom_node._bench_host_key", lambda: "test-host")
    bench_dir = tmp_path / "bench"
    _write_bench(
        bench_dir,
        {
            "host": "other-host",
            "entries": [
                {
                    "node": "depth",
                    "engine": "vda-small",
                    "device": "cpu",
                    "qualityPass": True,
                    "inputFrames": 300,
                    "wallTimeSeconds": 60.0,
                }
            ],
        },
    )

    seconds, source = beat_cost_estimate(90, "vda-small", bench_dir)

    assert seconds == pytest.approx(90 * 2.0)
    assert source == "planning-estimate"


@pytest.mark.parametrize("entries_key", ["entries", "results", "engines"])
def test_beat_cost_estimate_accepts_the_bench_array_aliases(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, entries_key: str
) -> None:
    """The TS parser's entries/results/engines aliases all price beats.

    Args:
        tmp_path: Pytest temp directory for the bench folder.
        monkeypatch: Pytest fixture pinning this host's bench key.
        entries_key: Array key naming the entries in the report.
    """
    monkeypatch.setattr("depth.cutroom_node._bench_host_key", lambda: "test-host")
    bench_dir = tmp_path / "bench"
    _write_bench(
        bench_dir,
        {
            "host": "test-host",
            entries_key: [
                {
                    "node": "depth",
                    "engine": "vda-small",
                    "device": "cpu",
                    "qualityPass": True,
                    "inputFrames": 300,
                    "wallTimeSeconds": 60.0,
                }
            ],
        },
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
    monkeypatch.setattr("depth.cutroom_node.find_bench_dir", lambda: None)
    monkeypatch.delenv("CUTROOM_BENCH_DIR", raising=False)
    monkeypatch.chdir(tmp_path)
    params = DepthRequest(engine="dav2-small-onnx", device="cpu")

    result = depth_handler(params, _request(tmp_path, params))  # type: ignore[arg-type]

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [SETUP_MISSING_CODE]
    assert "depth/setup.sh" in result.findings[0].hint


def test_depth_handler_failure_on_second_range_leaves_out_dir_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second-range failure stages nothing in out_dir (whole-run atomicity).

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the runner and trimmer.
    """
    _fake_setup(tmp_path, monkeypatch)
    calls = {"count": 0}

    def flaky_run(
        source: Path,
        output_dir: Path,
        *,
        max_res: int,
        grayscale: bool,
        device: str,
        vda_dir: Path,
        checkpoint_path: Path,
    ) -> DepthRunReport:
        """Succeed once, then fail like a killed upstream run.

        Args:
            source: Trimmed clip for this range.
            output_dir: Folder to write the fake videos into.
            max_res: Unused by the fake.
            grayscale: Unused by the fake.
            device: Unused by the fake.
            vda_dir: Unused by the fake.
            checkpoint_path: Unused by the fake.

        Returns:
            A report for the first range only.
        """
        calls["count"] += 1
        if calls["count"] == 2:
            raise RuntimeError("upstream died on range 2")
        return _fake_run_depth(
            source,
            output_dir,
            max_res=max_res,
            grayscale=grayscale,
            device=device,
            vda_dir=vda_dir,
            checkpoint_path=checkpoint_path,
        )

    monkeypatch.setattr("depth.cutroom_node._run_depth", flaky_run)
    monkeypatch.setattr("depth.cutroom_node._trim_clip", _fake_trim)
    params = DepthRequest(
        device="cpu",
        fps=30.0,
        cue_ranges=[
            CueRange(start_frame=0, end_frame=90),
            CueRange(start_frame=90, end_frame=180),
        ],
    )

    with pytest.raises(RuntimeError, match="upstream died"):
        depth_handler(params, _request(tmp_path, params))  # type: ignore[arg-type]

    assert list((tmp_path / "out").iterdir()) == []


def test_dav2_stills_failure_on_second_range_leaves_out_dir_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second-still failure stages no depth PNG in out_dir.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the ONNX runner and still grabber.
    """
    _fake_setup(tmp_path, monkeypatch)
    onnx_path = tmp_path / "depth_anything_v2_small.onnx"
    onnx_path.write_bytes(b"fake-onnx")
    monkeypatch.setattr("depth.cutroom_node.DAV2_ONNX_PATH", onnx_path)
    calls = {"count": 0}

    def fake_still(source: Path, frame: int, fps: float, out: Path) -> Path:
        """Write a placeholder still.

        Args:
            source: Input video (unused by the fake).
            frame: Source frame to grab (unused by the fake).
            fps: Clip frame rate (unused by the fake).
            out: Still path to write.

        Returns:
            The still path it wrote.
        """
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(b"still")
        return out

    def flaky_predict(still: Path, out: Path, onnx: Path) -> Path:
        """Succeed once, then fail like a broken ONNX session.

        Args:
            still: Grabbed still (unused by the fake).
            out: Depth PNG path to write.
            onnx: ONNX model path (unused by the fake).

        Returns:
            The depth PNG path it wrote, on the first call only.
        """
        calls["count"] += 1
        if calls["count"] == 2:
            raise RuntimeError("onnx died on still 2")
        out.write_bytes(b"depth-png")
        return out

    monkeypatch.setattr("depth.cutroom_node._extract_still", fake_still)
    monkeypatch.setattr("depth.cutroom_node._run_dav2_still", flaky_predict)
    params = DepthRequest(
        engine="dav2-small-onnx",
        device="cpu",
        fps=30.0,
        cue_ranges=[
            CueRange(start_frame=0, end_frame=90),
            CueRange(start_frame=90, end_frame=180),
        ],
    )

    with pytest.raises(RuntimeError, match="onnx died"):
        depth_handler(params, _request(tmp_path, params))  # type: ignore[arg-type]

    assert list((tmp_path / "out").iterdir()) == []
