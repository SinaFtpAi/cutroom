"""Tests for the check bridge operation (task P4.05).

Ports Studio ``grade_check.py`` behaviours: matching clips pass with
a JSON report, a large luma delta flags CR-W3402, identical grey in
8 bit and 10 bit passes, an Apple Log tag reads as Camera Log, and
scope stills are written on request.
"""

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from grade.cutwright_node import CheckRegion, CheckRequest, check_handler
from pydantic import ValidationError

from cutwright_py.protocol import PROTOCOL_VERSION, BridgeRequest

needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="needs FFmpeg and FFprobe",
)


def _clip(directory: Path, name: str, color: str, pix_fmt: str = "yuv420p") -> Path:
    """Generate one small solid-colour Rec.709 clip.

    Args:
        directory: Temp directory holding the clip.
        name: Output file name.
        color: lavfi colour, such as ``#404040``.
        pix_fmt: Pixel format of the encoded clip.

    Returns:
        Path of the generated clip.
    """
    path = directory / name
    codec = "libx264" if pix_fmt == "yuv420p" else "ffv1"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"color=c={color}:s=64x64:r=25:d=0.4",
            "-vf",
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
            "-c:v",
            codec,
            "-pix_fmt",
            pix_fmt,
            "-y",
            str(path),
        ],
        capture_output=True,
        check=True,
    )
    return path


def _request(tmp_path: Path, preview: Path, final: Path, params: dict[str, Any]) -> BridgeRequest:
    """Build one check bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        preview: Path of the preview clip.
        final: Path of the final clip.
        params: Check params as a plain dict.

    Returns:
        The bridge request.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="check",
        params=params,
        inputs={"preview": str(preview), "final": str(final)},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _read_report(path: Path) -> dict[str, Any]:
    """Read a check report JSON file.

    Args:
        path: Path of the report file.

    Returns:
        The report as a dict.
    """
    document: Any = json.loads(path.read_text(encoding="utf-8"))
    assert isinstance(document, dict)
    return document


@pytest.fixture()
def clips(tmp_path: Path) -> dict[str, Path]:
    """Generate dark preview and bright final clips.

    Args:
        tmp_path: Pytest temp directory for the clips.

    Returns:
        Mapping of clip kind to path.
    """
    return {
        "dark": _clip(tmp_path, "dark.mp4", "#404040"),
        "dark_copy": _clip(tmp_path, "dark_copy.mp4", "#404040"),
        "bright": _clip(tmp_path, "bright.mp4", "#c0c0c0"),
    }


@needs_ffmpeg
def test_check_matching_clips_pass_and_write_report(tmp_path: Path, clips: dict[str, Path]) -> None:
    """Matching exposure passes with no findings and a full JSON report.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    params: dict[str, Any] = {
        "timestampsSeconds": [0.2],
        "regions": [{"name": "face", "x": 0.25, "y": 0.25, "width": 0.5, "height": 0.5}],
    }
    request = _request(tmp_path, clips["dark"], clips["dark_copy"], params)
    result = check_handler(CheckRequest.model_validate(params), request)

    assert result.findings == []
    report = _read_report(Path(result.outputs["report"]))
    assert "Rec.709 SDR" in report["preview"]["expected_transform"]
    assert report["preview"]["bit_depth"] == 8
    assert report["flagged"] == []
    checks = report["checks"]
    assert len(checks) == 1
    assert abs(checks[0]["regions"][0]["y_delta"]) <= 2.0


@needs_ffmpeg
def test_check_exposure_delta_flags_cr_w3402(tmp_path: Path, clips: dict[str, Path]) -> None:
    """A large brightness jump flags the region with CR-W3402.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    params: dict[str, Any] = {
        "timestampsSeconds": [0.2],
        "regions": [{"name": "face", "x": 0.2, "y": 0.2, "width": 0.6, "height": 0.6}],
        "maxYDelta": 10.0,
    }
    request = _request(tmp_path, clips["dark"], clips["bright"], params)
    result = check_handler(CheckRequest.model_validate(params), request)

    assert [finding.code for finding in result.findings] == ["CR-W3402"]
    report = _read_report(Path(result.outputs["report"]))
    assert len(report["flagged"]) == 1
    assert report["flagged"][0]["y_delta"] > 50.0


@needs_ffmpeg
def test_check_eight_bit_vs_ten_bit_identical_grey_passes(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """Identical grey in 8-bit and 10-bit normalises to ~0 delta and passes.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    ten_bit = _clip(tmp_path, "grey10.mkv", "#404040", pix_fmt="yuv420p10le")
    params: dict[str, Any] = {"timestampsSeconds": [0.2], "maxYDelta": 2.0}
    request = _request(tmp_path, clips["dark"], ten_bit, params)
    result = check_handler(CheckRequest.model_validate(params), request)

    assert result.findings == []
    report = _read_report(Path(result.outputs["report"]))
    assert report["preview"]["bit_depth"] == 8
    assert report["final"]["bit_depth"] == 10
    assert abs(report["checks"][0]["regions"][0]["y_delta"]) <= 2.0


@needs_ffmpeg
def test_check_scope_stills_written_on_request(tmp_path: Path, clips: dict[str, Path]) -> None:
    """Scope stills mode writes preview and final waveform/vectorscope pairs.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    params: dict[str, Any] = {"timestampsSeconds": [0.2], "scopeStills": True}
    request = _request(tmp_path, clips["dark"], clips["dark_copy"], params)
    result = check_handler(CheckRequest.model_validate(params), request)

    report = _read_report(Path(result.outputs["report"]))
    assert len(report["scope_pairs"]) == 1
    assert Path(report["scope_pairs"][0]["preview"]).is_file()
    assert Path(report["scope_pairs"][0]["final"]).is_file()
    assert "previewScope0" in result.outputs
    assert "finalScope0" in result.outputs


@needs_ffmpeg
def test_check_apple_log_tag_reads_as_camera_log(tmp_path: Path) -> None:
    """Stream tags mentioning Apple Log trigger Camera Log detection.

    Args:
        tmp_path: Pytest temp directory.
    """
    apple = tmp_path / "apple.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=#404040:s=64x64:r=25:d=0.4",
            "-c:v",
            "ffv1",
            "-pix_fmt",
            "yuv420p",
            "-metadata:s:v:0",
            "com.apple.proapps.imageFormat=Apple Log",
            "-y",
            str(apple),
        ],
        capture_output=True,
        check=True,
    )
    params: dict[str, Any] = {"timestampsSeconds": [0.2]}
    request = _request(tmp_path, apple, apple, params)
    result = check_handler(CheckRequest.model_validate(params), request)

    report = _read_report(Path(result.outputs["report"]))
    assert "Camera Log" in report["preview"]["expected_transform"]


@needs_ffmpeg
def test_check_scope_stills_move_only_after_all_timestamps_succeed(
    tmp_path: Path, clips: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failure on the second timestamp leaves no final-named stills or report.

    Scope stills render into ``tmp_dir`` per timestamp and move into
    ``out_dir`` only after the whole loop succeeds (architecture
    section 6), so a crash mid-loop cannot leave final-named PNGs
    from the first timestamp behind.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
        monkeypatch: Pytest monkeypatch fixture for the still writer.
    """
    import grade.check_operation as check_module

    real_writer = check_module.write_scope_still
    calls = {"count": 0}

    def failing_writer(
        source: Path,
        timestamp: float,
        destination: Path,
        *,
        video_stream_index: int | None = None,
    ) -> None:
        """Render stills until the third call (second timestamp), then fail.

        Args:
            source: Media file to render from.
            timestamp: Frame time in seconds.
            destination: PNG path to write.
            video_stream_index: Probed picture stream index forwarded
                to the real writer.
        """
        calls["count"] += 1
        if calls["count"] > 2:
            msg = "simulated scope-still failure on the second timestamp"
            raise RuntimeError(msg)
        real_writer(source, timestamp, destination, video_stream_index=video_stream_index)

    monkeypatch.setattr(check_module, "write_scope_still", failing_writer)
    params: dict[str, Any] = {"timestampsSeconds": [0.2, 0.3], "scopeStills": True}
    request = _request(tmp_path, clips["dark"], clips["dark_copy"], params)
    with pytest.raises(RuntimeError, match="simulated"):
        check_handler(CheckRequest.model_validate(params), request)
    out_dir = tmp_path / "out"
    assert not out_dir.exists() or list(out_dir.iterdir()) == []


@needs_ffmpeg
def test_check_duplicate_timestamps_publish_distinct_scope_stills(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """Duplicate timestamps get distinct stills and one staged publish.

    Naming stills by timestamp alone collides when a timestamp repeats:
    the second render overwrites the first temp file and the publish
    move then fails partway, leaving partial results. The sample index
    belongs in every scope filename, and both pairs plus the report
    must land together.
    """
    params: dict[str, Any] = {"timestampsSeconds": [0.2, 0.2], "scopeStills": True}
    request = _request(tmp_path, clips["dark"], clips["dark_copy"], params)
    result = check_handler(CheckRequest.model_validate(params), request)

    preview_paths = {result.outputs["previewScope0"], result.outputs["previewScope1"]}
    final_paths = {result.outputs["finalScope0"], result.outputs["finalScope1"]}
    assert len(preview_paths) == 2
    assert len(final_paths) == 2
    for output_path in [*preview_paths, *final_paths, result.outputs["report"]]:
        assert Path(output_path).is_file()
    report = _read_report(Path(result.outputs["report"]))
    assert len(report["scope_pairs"]) == 2
    assert report["scope_pairs"][0]["preview"] != report["scope_pairs"][1]["preview"]


def test_check_handler_without_final_input_raises(tmp_path: Path, clips: dict[str, Path]) -> None:
    """A request without the final input is a clear handler error.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="check",
        params={"timestampsSeconds": [0.2]},
        inputs={"preview": str(clips["dark"])},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )
    with pytest.raises(ValueError, match="final"):
        check_handler(CheckRequest(timestamps_seconds=[0.2]), request)


def test_check_region_outside_frame_fails_validation() -> None:
    """A region spilling outside the normalized frame fails validation."""
    with pytest.raises(ValidationError):
        CheckRegion(name="face", x=0.8, y=0.0, width=0.5, height=0.5)


def test_check_request_needs_a_timestamp() -> None:
    """Zero timestamps fail params validation, not an empty report."""
    with pytest.raises(ValidationError):
        CheckRequest(timestamps_seconds=[])
