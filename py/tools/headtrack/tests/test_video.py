"""Video reader tests: corrupt input refuses, a synthetic clip streams."""

from __future__ import annotations

import shutil
import subprocess
from fractions import Fraction
from pathlib import Path

import pytest
from headtrack.video import FrameReader, VideoInfo, proxy_size


def test_proxy_size_keeps_even_dimensions_at_the_proxy_height() -> None:
    """A 1080x1920 input scales to an even 270x480 proxy."""
    assert proxy_size(1080, 1920, 480) == (270, 480)
    assert proxy_size(321, 241, 480) == (322, 242)


def test_frame_reader_refuses_a_corrupt_input(tmp_path: Path) -> None:
    """A text file is not a video: decoding raises instead of truncating.

    Regression: the reader sent stderr to DEVNULL and never checked the
    ffmpeg exit code, so a corrupt input silently yielded a short track.
    """
    if shutil.which("ffmpeg") is None:
        pytest.skip("ffmpeg is not on PATH")
    source = tmp_path / "not-a-video.mp4"
    source.write_text("this is not a video\n", encoding="utf-8")
    info = VideoInfo(width=320, height=240, fps=Fraction(25, 1))
    reader = FrameReader(source, info, 480)

    with pytest.raises(RuntimeError, match="ffmpeg failed to decode"):
        list(reader.frames())


def test_frame_reader_streams_a_synthetic_clip(tmp_path: Path) -> None:
    """A 12-frame synthetic clip yields 12 proxy frames at its own size."""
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
            "testsrc=size=320x240:rate=25:duration=0.48",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(clip),
        ],
        check=True,
    )
    info = VideoInfo(width=320, height=240, fps=Fraction(25, 1))
    frames = list(FrameReader(clip, info, 480).frames())

    assert len(frames) == 12
    assert frames[0].shape == (240, 320, 3)
