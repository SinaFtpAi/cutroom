"""Tests for the reference measure port (task P7.12) on synthetic clips."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from reference.measure import measure_reference

pytestmark = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="needs FFmpeg and FFprobe",
)


def _synthetic_clip(path: Path) -> None:
    """Build a 2.0s 25fps clip with cuts at frames 15 and 35 and a tone at 1.0s."""
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=25:d=0.6",
            "-f",
            "lavfi",
            "-i",
            "color=c=white:s=64x64:r=25:d=0.8",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=64x64:r=25:d=0.6",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=mono:d=1.0",
            "-f",
            "lavfi",
            "-i",
            "sine=f=1000:r=48000:d=1.0",
            "-filter_complex",
            "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a][4:a]concat=n=2:v=0:a=1[a]",
            "-map",
            "[v]",
            "-map",
            "[a]",
            "-c:v",
            "ffv1",
            "-c:a",
            "pcm_s16le",
            "-y",
            str(path),
        ],
        capture_output=True,
        check=True,
    )


@pytest.fixture()
def clip(tmp_path: Path) -> Path:
    """The synthetic clip path for one test."""
    video = tmp_path / "synthetic.mkv"
    _synthetic_clip(video)
    return video


def test_cuts_motion_audio_onset_and_labels(tmp_path: Path, clip: Path) -> None:
    """Detect planted cuts, motion spikes, audio onset within 1 frame and labels."""
    labels_path = tmp_path / "labels.json"
    labels_path.write_text(
        json.dumps(
            [
                {"label": "cut_one", "frame": 15, "kind": "cut"},
                {"label": "tone_start", "time": 1.0, "kind": "audio"},
                {"label": "missing_event", "time": 0.25},
            ]
        ),
        encoding="utf-8",
    )
    previews_dir = tmp_path / "previews"
    report = measure_reference(
        clip,
        crop=(8, 8, 32, 32),
        labels_path=labels_path,
        previews_dir=previews_dir,
    )
    cut_frames = [cut["frame"] for cut in report["cuts"]]
    assert cut_frames == [15, 35]
    assert any(
        sample["frame"] == 15 and sample["energy"] > 100.0 for sample in report["motionEnergy"]
    )
    assert report["audioOnsets"]
    assert abs(report["audioOnsets"][0]["frame"] - 25) <= 1

    by_label = {item["label"]: item for item in report["labels"]}
    assert by_label["cut_one"]["status"] == "matched"
    assert by_label["cut_one"]["errorFrames"] == 0
    assert by_label["tone_start"]["status"] == "matched"
    assert abs(by_label["tone_start"]["errorFrames"]) <= 1
    assert by_label["missing_event"]["status"] == "inconclusive"

    assert report["previews"] == ["cut_f00015.png", "cut_f00035.png"]
    for preview_file in report["previews"]:
        assert (previews_dir / preview_file).is_file()


def test_ambiguous_window_marks_label_inconclusive(tmp_path: Path, clip: Path) -> None:
    """Two cuts inside the same wide window must be marked inconclusive."""
    labels_path = tmp_path / "ambiguous.json"
    labels_path.write_text(
        json.dumps([{"label": "wide", "time": 1.0, "kind": "cut"}]), encoding="utf-8"
    )
    report = measure_reference(clip, labels_path=labels_path, window_seconds=0.5)
    assert report["labels"][0]["status"] == "inconclusive"
    assert "ambiguous" in report["labels"][0]["note"]


def test_vfr_cut_maps_to_true_decoded_frame_index(tmp_path: Path) -> None:
    """A VFR clip with PTS 0.0, 0.1, 1.0, 1.1s maps the 1.0s cut to frame 2."""
    vfr_clip = tmp_path / "vfr.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=10:d=0.2",
            "-f",
            "lavfi",
            "-i",
            "color=c=white:s=64x64:r=10:d=0.2",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0,setpts='if(lt(N,2),N*0.1/TB,(1.0+(N-2)*0.1)/TB)'[v]",
            "-map",
            "[v]",
            "-fps_mode",
            "passthrough",
            "-c:v",
            "ffv1",
            "-y",
            str(vfr_clip),
        ],
        capture_output=True,
        check=True,
    )
    previews_dir = tmp_path / "vfr_previews"
    report = measure_reference(vfr_clip, previews_dir=previews_dir)
    assert len(report["cuts"]) == 1
    assert report["cuts"][0]["frame"] == 2
    assert report["cuts"][0]["time"] == pytest.approx(1.0, abs=0.01)
    assert report["previews"] == ["cut_f00002.png"]
    assert (previews_dir / "cut_f00002.png").is_file()
