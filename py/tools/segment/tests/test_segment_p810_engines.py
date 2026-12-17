"""Tests for task P8.10: sam21-tiny CPU engine, cue ranges and long-beat warnings."""

import hashlib
import json
from pathlib import Path

import pytest
from pydantic import ValidationError
from segment.cutroom_node import (
    LONG_BEAT_CODE,
    PROMPT_OUTSIDE_RANGES_CODE,
    TRACK_MISSING_CODE,
    ClickPoint,
    CueRange,
    TrackRequest,
    TrackRunReport,
    beat_cost_estimate,
    track_handler,
)
from segment.segment import SAM_ENGINES


def _request(tmp_path: Path, inputs: dict[str, str] | None = None) -> object:
    """Build one track bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        inputs: Input name to path. Defaults to one ``video`` input.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest

    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="track",
        params={},
        inputs={"video": str(tmp_path / "in.mp4")} if inputs is None else inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _fake_setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Point the handler at a fake SAM clone and both checkpoints.

    Args:
        tmp_path: Pytest temp directory for the fake setup.
        monkeypatch: Pytest fixture for patching the setup paths.
    """
    sam2_dir = tmp_path / "sam2"
    sam2_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr("segment.cutroom_node.SAM2_DIR", sam2_dir)
    for attr, filename in (
        ("TINY_CHECKPOINT_PATH", "sam2.1_hiera_tiny.pt"),
        ("CHECKPOINT_PATH", "sam2.1_hiera_large.pt"),
    ):
        checkpoint = tmp_path / filename
        checkpoint.write_bytes(b"fake-checkpoint")
        monkeypatch.setattr(f"segment.cutroom_node.{attr}", checkpoint)
    monkeypatch.setattr(
        "segment.cutroom_node.EXPECTED_TINY_CHECKPOINT_SHA256",
        hashlib.sha256(b"fake-checkpoint").hexdigest(),
    )
    monkeypatch.setattr(
        "segment.cutroom_node.EXPECTED_CHECKPOINT_SHA256",
        hashlib.sha256(b"fake-checkpoint").hexdigest(),
    )
    # Pin the bench away: handler estimates must read as planning rates
    # on every machine, whatever bench/<host>.json exists here.
    monkeypatch.setattr("segment.cutroom_node.find_bench_dir", lambda: None)
    monkeypatch.delenv("CUTROOM_BENCH_DIR", raising=False)
    monkeypatch.chdir(tmp_path)


def _recording_run_track(calls: list[dict[str, object]]) -> object:
    """Build a fake track runner that records its arguments.

    Args:
        calls: List the fake appends one argument dict per call to.

    Returns:
        The fake runner function.
    """

    def fake_run_track(
        source: Path,
        output: Path,
        *,
        points: list[ClickPoint],
        box: object,
        frame: int,
        device: str,
        checkpoint_path: Path,
        sam2_dir: Path,
        config: str,
    ) -> TrackRunReport:
        """Record the call and write a placeholder mask.

        Args:
            source: Clip to track (the trimmed range clip, when ranged).
            output: Mask path to write.
            points: Click points.
            box: Optional prompt box.
            frame: Prompt frame inside the clip being tracked.
            device: Resolved device.
            checkpoint_path: Engine checkpoint the handler resolved.
            sam2_dir: SAM clone folder.
            config: SAM config the handler resolved for the engine.

        Returns:
            A report of the trimmed clip's frames on the CPU.
        """
        calls.append(
            {
                "source": source,
                "frame": frame,
                "checkpoint_path": checkpoint_path,
                "config": config,
            }
        )
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"fake-mask")
        return TrackRunReport(frames=90, seconds=1.0, device="cpu")

    return fake_run_track


def _fake_trim(
    source: Path, out: Path, *, start_frame: int, frame_count: int, fps: float
) -> Path:
    """Fake the ffmpeg trim: write a placeholder clip.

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
    out.write_bytes(b"trimmed")
    return out


def test_track_request_defaults_to_the_tiny_cpu_engine() -> None:
    """The default segment engine is sam21-tiny, with no cue ranges."""
    params = TrackRequest(points=[ClickPoint(x=1, y=2)])

    assert params.engine == "sam21-tiny"
    assert params.cue_ranges == []


def test_sam_engines_name_the_tiny_config_and_checkpoint() -> None:
    """sam21-tiny maps to the t config and its pinned checkpoint file."""
    tiny = SAM_ENGINES["sam21-tiny"]

    assert tiny.config == "configs/sam2.1/sam2.1_hiera_t.yaml"
    assert tiny.checkpoint_path.name == "sam2.1_hiera_tiny.pt"
    assert SAM_ENGINES["sam2.1-large"].config == "configs/sam2.1/sam2.1_hiera_l.yaml"


def test_track_request_rejects_an_unknown_engine() -> None:
    """Only the tiny and large SAM 2.1 engines are accepted."""
    with pytest.raises(ValidationError):
        TrackRequest(points=[ClickPoint(x=1, y=2)], engine="sam21-base")  # type: ignore[arg-type]


def test_beat_cost_estimate_uses_the_tiny_planning_rate() -> None:
    """Without a bench file, the tiny engine costs its planning rate per frame."""
    seconds, source = beat_cost_estimate(90, "sam21-tiny", None)

    assert seconds == pytest.approx(90 * 2.5)
    assert source == "planning-estimate"


def _write_bench(bench_dir: Path, report: object) -> None:
    """Write one bench report JSON into a bench folder.

    Args:
        bench_dir: Bench folder to write into.
        report: Report document to serialize.
    """
    bench_dir.mkdir(parents=True, exist_ok=True)
    (bench_dir / "host.json").write_text(json.dumps(report), encoding="utf-8")


def test_beat_cost_estimate_reads_a_canonical_cpu_bench_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A canonical CPU bench entry for this host sets the per-frame cost."""
    monkeypatch.setattr("segment.cutroom_node._bench_host_key", lambda: "test-host")
    bench_dir = tmp_path / "bench"
    _write_bench(
        bench_dir,
        {
            "host": "test-host",
            "results": [
                {
                    "node": "segment",
                    "engine": "sam21-tiny",
                    "device": "cpu",
                    "qualityPass": True,
                    "inputFrames": 300,
                    "wallTimeSeconds": 30.0,
                }
            ],
        },
    )

    seconds, source = beat_cost_estimate(90, "sam21-tiny", bench_dir)

    assert seconds == pytest.approx(9.0)
    assert source == "bench"


@pytest.mark.parametrize(
    "entry",
    [
        {"device": "cuda", "qualityPass": True, "inputFrames": 300, "wallTimeSeconds": 30.0},
        {"device": "cpu", "qualityPass": False, "inputFrames": 300, "wallTimeSeconds": 30.0},
        {"device": "cpu", "qualityPass": True, "frames": 300, "wallTimeSeconds": 30.0},
        {"device": "cpu", "qualityPass": True, "inputFrames": 300, "wallTimeSeconds": True},
        {"device": "cpu", "qualityPass": True, "inputFrames": -5, "wallTimeSeconds": 30.0},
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
    monkeypatch.setattr("segment.cutroom_node._bench_host_key", lambda: "test-host")
    bench_dir = tmp_path / "bench"
    _write_bench(
        bench_dir,
        {
            "host": "test-host",
            "entries": [{"node": "segment", "engine": "sam21-tiny", **entry}],
        },
    )

    seconds, source = beat_cost_estimate(90, "sam21-tiny", bench_dir)

    assert seconds == pytest.approx(90 * 2.5)
    assert source == "planning-estimate"


def test_beat_cost_estimate_ignores_another_hosts_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A report measured on another host never prices this host's beats."""
    monkeypatch.setattr("segment.cutroom_node._bench_host_key", lambda: "test-host")
    bench_dir = tmp_path / "bench"
    _write_bench(
        bench_dir,
        {
            "host": "other-host",
            "entries": [
                {
                    "node": "segment",
                    "engine": "sam21-tiny",
                    "device": "cpu",
                    "qualityPass": True,
                    "inputFrames": 300,
                    "wallTimeSeconds": 30.0,
                }
            ],
        },
    )

    seconds, source = beat_cost_estimate(90, "sam21-tiny", bench_dir)

    assert seconds == pytest.approx(90 * 2.5)
    assert source == "planning-estimate"


def test_handler_tracks_only_inside_the_cue_range_with_a_shifted_prompt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cue range trims the clip and shifts the prompt frame into the trim.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the runner, trimmer and setup.
    """
    _fake_setup(tmp_path, monkeypatch)
    calls: list[dict[str, object]] = []
    monkeypatch.setattr("segment.cutroom_node._run_track", _recording_run_track(calls))
    monkeypatch.setattr("segment.cutroom_node._trim_clip", _fake_trim)
    params = TrackRequest(
        points=[ClickPoint(x=10, y=20)],
        frame=150,
        device="cpu",
        fps=30.0,
        cue_ranges=[CueRange(start_frame=120, end_frame=210)],
    )

    result = track_handler(params, _request(tmp_path))  # type: ignore[arg-type]

    assert result.outputs.keys() == {"mask_0"}
    assert calls[0]["frame"] == 30
    assert str(calls[0]["source"]).endswith("range_0.mp4")
    assert calls[0]["config"] == "configs/sam2.1/sam2.1_hiera_t.yaml"
    assert Path(str(calls[0]["checkpoint_path"])).name == "sam2.1_hiera_tiny.pt"


def test_handler_refuses_a_prompt_outside_every_cue_range(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A prompt frame in no cue range stops before any tracking runs.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the setup paths.
    """
    _fake_setup(tmp_path, monkeypatch)
    params = TrackRequest(
        points=[ClickPoint(x=10, y=20)],
        frame=500,
        device="cpu",
        fps=30.0,
        cue_ranges=[CueRange(start_frame=120, end_frame=210)],
    )

    result = track_handler(params, _request(tmp_path))  # type: ignore[arg-type]

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [PROMPT_OUTSIDE_RANGES_CODE]
    assert result.findings[0].hint == (
        "Move the prompt frame so every cue range holds it, "
        "or drop the cue ranges to track the whole segment."
    )


def test_handler_refuses_a_prompt_missing_from_one_of_several_ranges(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A prompt inside only some ranges refuses; seeding is never clamped.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the runner and setup paths.
    """
    _fake_setup(tmp_path, monkeypatch)
    calls: list[dict[str, object]] = []
    monkeypatch.setattr("segment.cutroom_node._run_track", _recording_run_track(calls))
    monkeypatch.setattr("segment.cutroom_node._trim_clip", _fake_trim)
    params = TrackRequest(
        points=[ClickPoint(x=10, y=20)],
        frame=30,
        device="cpu",
        fps=30.0,
        cue_ranges=[
            CueRange(start_frame=0, end_frame=90),
            CueRange(start_frame=180, end_frame=270),
        ],
    )

    result = track_handler(params, _request(tmp_path))  # type: ignore[arg-type]

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [PROMPT_OUTSIDE_RANGES_CODE]
    assert result.findings[0].data == {"frame": 30, "startFrame": 180, "endFrame": 270}
    assert calls == []
    out_dir = tmp_path / "out"
    assert not out_dir.exists() or list(out_dir.iterdir()) == []


def test_handler_failure_on_second_range_leaves_out_dir_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second-range failure stages no mask in out_dir (whole-run atomicity).

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the runner, trimmer and setup.
    """
    _fake_setup(tmp_path, monkeypatch)
    calls: list[dict[str, object]] = []
    recording = _recording_run_track(calls)

    def flaky_run_track(
        source: Path,
        output: Path,
        *,
        points: list[ClickPoint],
        box: object,
        frame: int,
        device: str,
        checkpoint_path: Path,
        sam2_dir: Path,
        config: str,
    ) -> TrackRunReport:
        """Succeed once, then fail like a killed tracking run.

        Args:
            source: Clip to track.
            output: Mask path to write.
            points: Click points.
            box: Optional prompt box.
            frame: Prompt frame inside the clip.
            device: Resolved device.
            checkpoint_path: Engine checkpoint.
            sam2_dir: SAM clone folder.
            config: SAM config for the engine.

        Returns:
            A report for the first range only.
        """
        if calls:
            raise RuntimeError("tracking died on range 2")
        return recording(  # type: ignore[return-value]
            source,
            output,
            points=points,
            box=box,
            frame=frame,
            device=device,
            checkpoint_path=checkpoint_path,
            sam2_dir=sam2_dir,
            config=config,
        )

    monkeypatch.setattr("segment.cutroom_node._run_track", flaky_run_track)
    monkeypatch.setattr("segment.cutroom_node._trim_clip", _fake_trim)
    # Overlapping ranges both hold the prompt, so only the failure stops it.
    params = TrackRequest(
        points=[ClickPoint(x=10, y=20)],
        frame=30,
        device="cpu",
        fps=30.0,
        cue_ranges=[
            CueRange(start_frame=0, end_frame=90),
            CueRange(start_frame=0, end_frame=120),
        ],
    )

    with pytest.raises(RuntimeError, match="tracking died"):
        track_handler(params, _request(tmp_path))  # type: ignore[arg-type]

    assert list((tmp_path / "out").iterdir()) == []


def test_long_beat_warns_with_the_cost_estimate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cue range over 4 s earns one CR-W2111 warning carrying the estimate.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the runner, trimmer and setup.
    """
    _fake_setup(tmp_path, monkeypatch)
    monkeypatch.setattr("segment.cutroom_node._run_track", _recording_run_track([]))
    monkeypatch.setattr("segment.cutroom_node._trim_clip", _fake_trim)
    params = TrackRequest(
        points=[ClickPoint(x=10, y=20)],
        frame=30,
        device="cpu",
        fps=30.0,
        cue_ranges=[CueRange(start_frame=0, end_frame=180)],
    )

    result = track_handler(params, _request(tmp_path))  # type: ignore[arg-type]

    assert LONG_BEAT_CODE in [finding.code for finding in result.findings]
    warning = next(f for f in result.findings if f.code == LONG_BEAT_CODE)
    assert warning.data is not None
    assert warning.data["rangeFrames"] == 180
    assert warning.data["estimatedSeconds"] == pytest.approx(180 * 2.5)


def test_missing_tiny_checkpoint_names_the_tiny_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A missing tiny checkpoint reports the segment setup error.

    Args:
        tmp_path: Pytest temp directory for the request and fake setup.
        monkeypatch: Pytest fixture for patching the setup paths.
    """
    _fake_setup(tmp_path, monkeypatch)
    Path(tmp_path / "sam2.1_hiera_tiny.pt").unlink()
    params = TrackRequest(points=[ClickPoint(x=1, y=2)], device="cpu")

    result = track_handler(params, _request(tmp_path))  # type: ignore[arg-type]

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [TRACK_MISSING_CODE]
    assert "sam2.1_hiera_tiny.pt" in result.findings[0].message
