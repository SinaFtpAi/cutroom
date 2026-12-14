"""Tests for the reference bridge operations: ``fetch`` and ``measure`` (P7.12)."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from pydantic import ValidationError
from reference.cutroom_node import (
    FETCH_CODE,
    MISSING_INPUT_CODE,
    FetchParams,
    MeasureParams,
    fetch_to_request,
    measure_to_request,
)
from test_fetch import FakeYtDlp, _which_found

from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest  # type: ignore[import-untyped]


def _request(
    tmp_path: Path, operation: str, inputs: dict[str, str] | None = None
) -> BridgeRequest:
    """One bridge request pointed at per-test out and tmp folders."""
    out_dir = tmp_path / "out"
    tmp_dir = tmp_path / "tmp"
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation=operation,
        params={},
        inputs=inputs or {},
        out_dir=str(out_dir),
        tmp_dir=str(tmp_dir),
    )


def test_fetch_writes_video_metadata_thumbnail_and_record(tmp_path: Path) -> None:
    """The fetch operation lands the files and a record the CLI can copy."""
    staging = tmp_path / "tmp" / "fetch"
    runner = FakeYtDlp(staging, "reel-42")
    request = _request(tmp_path, "fetch")
    response = fetch_to_request(
        runner, _which_found, FetchParams(url="https://example.com/v", name="reel-42"), request
    )
    assert response.findings == []
    video_path = response.outputs["video"]
    assert Path(video_path).read_bytes() == b"video"
    assert Path(response.outputs["metadata"]).is_file()
    assert Path(response.outputs["thumbnail"]).is_file()
    record = json.loads(Path(response.outputs["record"]).read_text(encoding="utf-8"))
    assert record == {
        "url": "https://example.com/v",
        "name": "reel-42",
        "video": "reel-42.mp4",
        "metadata": "reel-42.info.json",
        "thumbnail": "reel-42.jpg",
    }


def test_fetch_failure_is_a_registered_finding(tmp_path: Path) -> None:
    """A yt-dlp failure becomes CR-E2140 with no outputs."""
    staging = tmp_path / "tmp" / "fetch"
    runner = FakeYtDlp(staging, "reel-42", returncode=1)
    request = _request(tmp_path, "fetch")
    response = fetch_to_request(
        runner, _which_found, FetchParams(url="https://example.com/v", name="reel-42"), request
    )
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == [FETCH_CODE]
    assert response.findings[0].hint


def test_fetch_params_reject_a_bad_max_height() -> None:
    """The fetch height cap must be positive."""
    with pytest.raises(ValidationError, match="maxHeight"):
        FetchParams(url="https://example.com/v", maxHeight=0)


def test_measure_without_a_video_input_is_a_finding(tmp_path: Path) -> None:
    """A measure request with no video input is refused, not a crash."""
    request = _request(tmp_path, "measure")
    response = measure_to_request(MeasureParams(), request)
    assert response.outputs == {}
    assert len(response.findings) == 1
    assert response.findings[0].code == MISSING_INPUT_CODE


@pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="needs FFmpeg and FFprobe",
)
def test_measure_reports_planted_cuts_within_one_frame(tmp_path: Path) -> None:
    """The measure operation finds the synthetic cuts at frames 15 and 35."""
    clip = tmp_path / "synthetic.mkv"
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error",
            "-f", "lavfi", "-i", "color=c=black:s=64x64:r=25:d=0.6",
            "-f", "lavfi", "-i", "color=c=white:s=64x64:r=25:d=0.8",
            "-f", "lavfi", "-i", "color=c=red:s=64x64:r=25:d=0.6",
            "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
            "-map", "[v]",
            "-c:v", "ffv1", "-y", str(clip),
        ],
        capture_output=True,
        check=True,
    )
    request = _request(tmp_path, "measure", inputs={"video": str(clip)})
    response = measure_to_request(MeasureParams(), request)
    assert response.findings == []
    report = json.loads(Path(response.outputs["report"]).read_text(encoding="utf-8"))
    assert [cut["frame"] for cut in report["cuts"]] == [15, 35]
    markdown = Path(response.outputs["markdown"]).read_text(encoding="utf-8")
    assert "# Reference Beat Sheet" in markdown


def test_measure_params_reject_a_short_crop() -> None:
    """A crop must hold exactly x, y, width and height."""
    with pytest.raises(ValidationError, match="crop"):
        MeasureParams(crop=[8, 8, 32])
