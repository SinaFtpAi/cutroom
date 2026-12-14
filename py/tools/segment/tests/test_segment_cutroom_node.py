"""Tests for the segment bridge operation: SAM 2.1 object tracking."""

import hashlib
import io
import json
from pathlib import Path

import pytest
from pydantic import ValidationError
from segment.cutroom_node import (
    CPU_FALLBACK_CODE,
    MISSING_INPUT_CODE,
    TRACK_MISSING_CODE,
    BoxPrompt,
    ClickPoint,
    TrackRequest,
    TrackRunReport,
    main,
    track_handler,
)
from segment.segment import parse_box, parse_xy

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]


def _request(tmp_path: Path, inputs: dict[str, str] | None = None) -> BridgeRequest:
    """Build one track bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        inputs: Input name to path. Defaults to one ``video`` input.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="track",
        params={},
        inputs={"video": str(tmp_path / "in.mp4")} if inputs is None else inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _fake_run_track(
    source: Path,
    output: Path,
    *,
    points: list[ClickPoint],
    box: BoxPrompt | None,
    frame: int,
    device: str,
    checkpoint_path: Path,
    sam2_dir: Path,
    config: str,
) -> TrackRunReport:
    """Fake the SAM run: write a placeholder mask and report CPU frames.

    Args:
        source: Input video path (unused by the fake).
        output: Mask path to write, in the request tmp folder.
        points: Positive click points (unused by the fake).
        box: Optional prompt box (unused by the fake).
        frame: Prompt frame (unused by the fake).
        device: Device the handler resolved (recorded in the report).
        checkpoint_path: SAM checkpoint path (unused by the fake).
        sam2_dir: SAM 2 clone folder (unused by the fake).
        config: SAM predictor config (unused by the fake).

    Returns:
        A report of 300 frames processed on the CPU.
    """
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(b"fake-mask")
    return TrackRunReport(frames=300, seconds=1.0, device="cpu")


def _fake_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, content: bytes = b"fake-checkpoint"
) -> Path:
    """Point the handler at a fake SAM clone and checkpoint in a temp folder.

    Args:
        tmp_path: Pytest temp directory for the fake setup and request folders.
        monkeypatch: Pytest fixture for patching the setup paths.
        content: Fake checkpoint bytes whose SHA-256 the handler must accept.

    Returns:
        The fake checkpoint path.
    """
    sam2_dir = tmp_path / "sam2"
    sam2_dir.mkdir(parents=True, exist_ok=True)
    checkpoint = tmp_path / "sam2.1_hiera_large.pt"
    checkpoint.write_bytes(content)
    monkeypatch.setattr("segment.cutroom_node.SAM2_DIR", sam2_dir)
    monkeypatch.setattr("segment.cutroom_node.CHECKPOINT_PATH", checkpoint)
    monkeypatch.setattr("segment.cutroom_node.TINY_CHECKPOINT_PATH", checkpoint)
    monkeypatch.setattr(
        "segment.cutroom_node.EXPECTED_CHECKPOINT_SHA256",
        hashlib.sha256(content).hexdigest(),
    )
    monkeypatch.setattr(
        "segment.cutroom_node.EXPECTED_TINY_CHECKPOINT_SHA256",
        hashlib.sha256(content).hexdigest(),
    )
    return checkpoint


def test_track_request_needs_a_point_or_a_box() -> None:
    """Reject a prompt with neither a click point nor a box."""
    with pytest.raises(ValidationError):
        TrackRequest()


def test_track_request_accepts_a_box_alone() -> None:
    """Accept one prompt box with no click points."""
    request = TrackRequest(box=BoxPrompt(x1=0, y1=10, x2=100, y2=200))

    assert request.box is not None
    assert request.box.x2 == 100
    assert request.points == []


def test_box_prompt_must_run_left_to_right_and_top_to_bottom() -> None:
    """Reject a box whose corners are swapped."""
    with pytest.raises(ValidationError):
        BoxPrompt(x1=100, y1=0, x2=50, y2=10)


def test_parse_xy_and_parse_box() -> None:
    """Parse the CLI point and box spellings, and reject malformed ones."""
    assert parse_xy("1024,2219") == (1024.0, 2219.0)
    assert parse_box("0,650,1920,2950").tolist() == [0.0, 650.0, 1920.0, 2950.0]
    with pytest.raises(ValueError, match="expected X,Y"):
        parse_xy("1024")
    with pytest.raises(ValueError, match="expected X1,Y1,X2,Y2"):
        parse_box("0,650,1920")


def test_track_handler_writes_mask_and_reports_cpu_estimate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run on the CPU: the mask lands in out_dir with an info estimate finding.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the setup and track runner.
    """
    _fake_setup(tmp_path, monkeypatch)
    monkeypatch.setattr("segment.cutroom_node._run_track", _fake_run_track)
    params = TrackRequest(points=[ClickPoint(x=1024, y=2219)], device="cpu")

    result = track_handler(params, _request(tmp_path))

    output_path = Path(result.outputs["mask"])
    assert output_path == tmp_path / "out" / "mask.mp4"
    assert output_path.read_bytes() == b"fake-mask"
    assert len(result.findings) == 1
    finding = result.findings[0]
    assert finding.code == CPU_FALLBACK_CODE
    assert finding.data is not None
    assert finding.data["frames"] == 300
    assert finding.data["estimatedSeconds"] == 300 * 2.5


def test_track_handler_without_a_video_input_reports_the_missing_input(
    tmp_path: Path,
) -> None:
    """Refuse a request with no video input as one error finding, no outputs.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    params = TrackRequest(points=[ClickPoint(x=1, y=2)])
    result = track_handler(params, _request(tmp_path, inputs={}))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [MISSING_INPUT_CODE]


def test_track_handler_reports_a_missing_checkpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Point at the model cache when the SAM checkpoint is not there yet.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the setup paths and runner.
    """
    _fake_setup(tmp_path, monkeypatch).unlink()

    def forbidden_run(
        source: Path,
        output: Path,
        *,
        points: list[ClickPoint],
        box: BoxPrompt | None,
        frame: int,
        device: str,
        checkpoint_path: Path,
        sam2_dir: Path,
        config: str,
    ) -> TrackRunReport:
        """Fail the test if tracking runs without its checkpoint.

        Args:
            source: Input video path.
            output: Mask path.
            points: Positive click points.
            box: Optional prompt box.
            frame: Prompt frame.
            device: Resolved device.
            checkpoint_path: SAM checkpoint path.
            sam2_dir: SAM 2 clone folder.
            config: SAM predictor config.

        Returns:
            Never returns.
        """
        msg = "tracking must not run without a checkpoint"
        raise AssertionError(msg)

    monkeypatch.setattr("segment.cutroom_node._run_track", forbidden_run)
    params = TrackRequest(points=[ClickPoint(x=1, y=2)], device="cpu")

    result = track_handler(params, _request(tmp_path))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [TRACK_MISSING_CODE]
    assert ".cache/cutroom/models" in result.findings[0].hint


def test_track_handler_reports_a_checkpoint_with_a_wrong_hash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Refuse a checkpoint whose SHA-256 does not match the pinned one.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the setup paths.
    """
    _fake_setup(tmp_path, monkeypatch, content=b"corrupt")
    monkeypatch.setattr("segment.cutroom_node.EXPECTED_CHECKPOINT_SHA256", "0" * 64)
    monkeypatch.setattr("segment.cutroom_node.EXPECTED_TINY_CHECKPOINT_SHA256", "0" * 64)
    params = TrackRequest(points=[ClickPoint(x=1, y=2)], device="cpu")

    result = track_handler(params, _request(tmp_path))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [TRACK_MISSING_CODE]


def test_track_handler_refuses_cuda_without_a_gpu_when_fallback_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stop a cuda request on a GPU-less machine when fallback is refused.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for faking GPU availability.
    """
    monkeypatch.setattr("segment.cutroom_node._gpu_available", lambda: False)
    params = TrackRequest(
        points=[ClickPoint(x=1, y=2)], device="cuda", allow_cpu_fallback=False
    )

    result = track_handler(params, _request(tmp_path))

    assert result.outputs == {}
    assert result.findings[0].code == "CR-E2112"


def test_run_track_round_trips_one_request_to_one_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the setup and track runner.
    """
    _fake_setup(tmp_path, monkeypatch)
    monkeypatch.setattr("segment.cutroom_node._run_track", _fake_run_track)
    request = BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="track",
        params={
            "points": [{"x": 1024, "y": 2219}],
            "device": "cpu",
        },
        inputs={"video": str(tmp_path / "in.mp4")},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("track", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"mask": str(tmp_path / "out" / "mask.mp4")}


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and one JSON error line.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    code = main([])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.out == ""
    assert json.loads(captured.err)["level"] == "error"


def test_sha256_file_hashes_in_chunks(tmp_path: Path) -> None:
    """Hash one file and match the one-shot digest.

    Args:
        tmp_path: Pytest temp directory holding the hashed file.
    """
    from segment.segment import sha256_file

    payload = tmp_path / "checkpoint.pt"
    payload.write_bytes(b"xyz" * 1000)

    assert sha256_file(payload) == hashlib.sha256(b"xyz" * 1000).hexdigest()


def test_probe_reads_a_synthetic_video(tmp_path: Path) -> None:
    """Probe size and frame rate of an ffmpeg-made clip.

    Args:
        tmp_path: Pytest temp directory holding the synthetic clip.
    """
    import shutil
    import subprocess

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        pytest.skip("ffmpeg is not on PATH")
    clip = tmp_path / "clip.mp4"
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=160x120:rate=25:duration=0.4",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(clip),
        ],
        check=True,
    )
    from segment.segment import probe

    width, height, fps = probe(clip)

    assert (width, height) == (160, 120)
    assert float(fps) == pytest.approx(25.0)
