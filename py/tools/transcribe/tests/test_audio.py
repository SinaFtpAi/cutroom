import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from transcribe.audio import AudioLoader

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="FFmpeg not installed")


@needs_ffmpeg
def test_decodes_any_media_to_16k_mono(tmp_path: Path) -> None:
    source = tmp_path / "tone.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-ac",
            "2",
            "-ar",
            "48000",
            str(source),
        ],
        check=True,
    )
    samples = AudioLoader().load(source)
    assert samples.dtype == np.float32
    assert abs(len(samples) - 16_000) < 400
    assert float(np.abs(samples).max()) > 0.1


@needs_ffmpeg
def test_missing_file_is_a_clear_error(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        AudioLoader().load(tmp_path / "nope.wav")
