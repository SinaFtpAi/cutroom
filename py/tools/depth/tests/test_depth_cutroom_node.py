"""Tests for the depth bridge operation: Video Depth Anything depth video."""

import hashlib
import io
import json
from pathlib import Path

import pytest
from depth.cutroom_node import (
    CPU_FALLBACK_CODE,
    MISSING_INPUT_CODE,
    SETUP_MISSING_CODE,
    DepthRequest,
    DepthRunReport,
    depth_handler,
    main,
)

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]


def _request(tmp_path: Path, inputs: dict[str, str] | None = None) -> BridgeRequest:
    """Build one depth bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        inputs: Input name to path. Defaults to one ``video`` input.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="depth",
        params={"device": "cpu"},
        inputs={"video": str(tmp_path / "clip.mp4")} if inputs is None else inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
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
    """Fake the upstream run: write source and depth videos like run.py does.

    Args:
        source: Input video path, named ``clip.mp4`` in these tests.
        output_dir: Folder the upstream writes ``<name>_src/_vis.mp4`` into.
        max_res: Long-side cap (unused by the fake).
        grayscale: Grayscale flag (unused by the fake).
        device: Device the handler resolved (unused by the fake).
        vda_dir: Upstream clone folder (unused by the fake).
        checkpoint_path: Small-model checkpoint path (unused by the fake).

    Returns:
        A report of 300 frames with both output paths in ``output_dir``.
    """
    output_dir.mkdir(parents=True, exist_ok=True)
    source_out = output_dir / "clip_src.mp4"
    depth_out = output_dir / "clip_vis.mp4"
    source_out.write_bytes(b"fake-source")
    depth_out.write_bytes(b"fake-depth")
    return DepthRunReport(depth_path=depth_out, source_path=source_out, frames=300)


def _fake_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, content: bytes = b"fake-checkpoint"
) -> Path:
    """Point the handler at a fake upstream clone and checkpoint in a temp folder.

    Args:
        tmp_path: Pytest temp directory for the fake setup and request folders.
        monkeypatch: Pytest fixture for patching the setup paths.
        content: Fake checkpoint bytes whose SHA-256 the handler must accept.

    Returns:
        The fake checkpoint path.
    """
    vda_dir = tmp_path / "vda"
    vda_dir.mkdir(parents=True, exist_ok=True)
    (vda_dir / "run.py").write_text("# fake upstream run.py\n", encoding="utf-8")
    checkpoint = tmp_path / "video_depth_anything_vits.pth"
    checkpoint.write_bytes(content)
    monkeypatch.setattr("depth.cutroom_node.VDA_DIR", vda_dir)
    monkeypatch.setattr("depth.cutroom_node.CHECKPOINT_PATH", checkpoint)
    monkeypatch.setattr(
        "depth.cutroom_node.EXPECTED_CHECKPOINT_SHA256",
        hashlib.sha256(content).hexdigest(),
    )
    return checkpoint


def test_depth_handler_writes_depth_and_source_with_cpu_estimate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run on the CPU: both videos land in out_dir with an info estimate finding.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the setup and depth runner.
    """
    _fake_setup(tmp_path, monkeypatch)
    monkeypatch.setattr("depth.cutroom_node._run_depth", _fake_run_depth)

    result = depth_handler(DepthRequest(device="cpu"), _request(tmp_path))

    assert result.outputs == {
        "depth": str(tmp_path / "out" / "clip_vis.mp4"),
        "source": str(tmp_path / "out" / "clip_src.mp4"),
    }
    assert Path(result.outputs["depth"]).read_bytes() == b"fake-depth"
    assert Path(result.outputs["source"]).read_bytes() == b"fake-source"
    assert len(result.findings) == 1
    finding = result.findings[0]
    assert finding.code == CPU_FALLBACK_CODE
    assert finding.data is not None
    assert finding.data["frames"] == 300
    assert finding.data["estimatedSeconds"] == 300 * 2.0


def test_depth_handler_without_a_video_input_reports_the_missing_input(
    tmp_path: Path,
) -> None:
    """Refuse a request with no video input as one error finding, no outputs.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    result = depth_handler(DepthRequest(device="cpu"), _request(tmp_path, inputs={}))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [MISSING_INPUT_CODE]


def test_depth_handler_reports_a_missing_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Point at setup.sh when the upstream clone or checkpoint is not there.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the setup paths.
    """
    _fake_setup(tmp_path, monkeypatch).unlink()
    params = DepthRequest(device="cpu")

    result = depth_handler(params, _request(tmp_path))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [SETUP_MISSING_CODE]
    assert ".cache/cutroom/models" in result.findings[0].hint


def test_depth_handler_refuses_cuda_without_a_gpu_when_fallback_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stop a cuda request on a GPU-less machine when fallback is refused.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for faking GPU availability.
    """
    monkeypatch.setattr("depth.cutroom_node._gpu_available", lambda: False)
    params = DepthRequest(device="cuda", allow_cpu_fallback=False)

    result = depth_handler(params, _request(tmp_path))

    assert result.outputs == {}
    assert result.findings[0].code == "CR-E2112"


def test_run_depth_round_trips_one_request_to_one_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the setup and depth runner.
    """
    _fake_setup(tmp_path, monkeypatch)
    monkeypatch.setattr("depth.cutroom_node._run_depth", _fake_run_depth)
    request = _request(tmp_path)
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("depth", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {
        "depth": str(tmp_path / "out" / "clip_vis.mp4"),
        "source": str(tmp_path / "out" / "clip_src.mp4"),
    }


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
    from depth.depth import sha256_file

    payload = tmp_path / "checkpoint.pth"
    payload.write_bytes(b"qwe" * 1000)

    assert sha256_file(payload) == hashlib.sha256(b"qwe" * 1000).hexdigest()


def test_probe_frame_count_reads_a_synthetic_video(tmp_path: Path) -> None:
    """Count frames of an ffmpeg-made clip.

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
    from depth.depth import probe_frame_count

    assert probe_frame_count(clip) == 10
