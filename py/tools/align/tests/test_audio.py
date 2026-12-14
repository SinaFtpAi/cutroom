"""Tests for `align.audio.AudioLoader`: FFmpeg decoding of synthetic media."""

from __future__ import annotations

import shutil
import struct
import subprocess
import wave
from typing import TYPE_CHECKING

import numpy as np
import pytest

from align.audio import SAMPLE_RATE, AudioLoader

if TYPE_CHECKING:
    from pathlib import Path


def write_tone(path: Path, *, rate: int = 8000, frames: int = 4000, amplitude: int = 8192) -> Path:
    """Writes a mono 16-bit wav holding a constant DC level (amplitude/32768 ≈ 0.25)."""
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"".join(struct.pack("<h", amplitude) for _ in range(frames)))
    return path


def write_position_signal(path: Path, *, rate: int = 8000, frames: int = 8000) -> Path:
    """Writes a sawtooth whose value encodes its own position in the file.

    Every 0.1 s (800 samples at 8 kHz) the level ramps from -0.49 to +0.49,
    so a window decoded from the wrong offset cannot accidentally match the
    slice a full decode gives for the requested span.
    """
    period = rate // 10
    values = [
        round(-16000 + (index % period) * 32000 / (period - 1)) for index in range(frames)
    ]
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"".join(struct.pack("<h", value) for value in values))
    return path


def test_load_decodes_a_synthetic_wav_to_float32_samples(tmp_path: Path) -> None:
    path = write_tone(tmp_path / "tone.wav")

    samples = AudioLoader(sample_rate=8000).load(path)

    assert samples.dtype == np.float32
    assert len(samples) == 4000
    assert float(samples.mean()) == pytest.approx(0.25, abs=0.01)


def test_load_resamples_to_the_loader_sample_rate(tmp_path: Path) -> None:
    path = write_tone(tmp_path / "tone.wav")

    samples = AudioLoader().load(path)

    assert AudioLoader().sample_rate == SAMPLE_RATE == 16000
    assert len(samples) == 8000
    assert float(samples.mean()) == pytest.approx(0.25, abs=0.01)


def test_load_missing_file_is_a_file_not_found_error(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError, match="No such file"):
        AudioLoader().load(tmp_path / "missing.wav")


def test_load_window_decodes_only_the_requested_span(tmp_path: Path) -> None:
    path = write_tone(tmp_path / "tone.wav")

    samples = AudioLoader(sample_rate=8000).load_window(path, 0.1, 0.3)

    assert samples.dtype == np.float32
    assert len(samples) == 1600
    assert float(samples.mean()) == pytest.approx(0.25, abs=0.01)


def test_load_window_matches_the_matching_slice_of_a_full_decode(tmp_path: Path) -> None:
    # Position-sensitive fixture at the loader's own rate: the window must
    # equal the same span of `load`, sample for sample (within quantization),
    # which a constant tone cannot pin. A seek off by even a few samples
    # shifts the ramp and fails this.
    path = write_position_signal(tmp_path / "ramp.wav")
    loader = AudioLoader(sample_rate=8000)

    full = loader.load(path)
    window = loader.load_window(path, 0.1, 0.3)

    assert window.dtype == np.float32
    np.testing.assert_allclose(window, full[800:2400], atol=1e-3)
    # A second, later span guards a seek that is right at the start only.
    np.testing.assert_allclose(loader.load_window(path, 0.55, 0.75), full[4400:6000], atol=1e-3)


def test_load_window_rejects_an_empty_or_backwards_span(tmp_path: Path) -> None:
    path = write_tone(tmp_path / "tone.wav")

    with pytest.raises(ValueError, match="window end must be after window start"):
        AudioLoader(sample_rate=8000).load_window(path, 0.3, 0.3)
    with pytest.raises(ValueError, match="window end must be after window start"):
        AudioLoader(sample_rate=8000).load_window(path, 0.3, 0.1)


def test_load_window_missing_file_is_a_file_not_found_error(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError, match="No such file"):
        AudioLoader(sample_rate=8000).load_window(tmp_path / "missing.wav", 0.0, 1.0)


def test_duration_reports_the_file_length_without_decoding_it(tmp_path: Path) -> None:
    path = write_tone(tmp_path / "tone.wav")

    assert AudioLoader(sample_rate=8000).duration(path) == pytest.approx(0.5, abs=0.05)


def test_duration_missing_file_is_a_file_not_found_error(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError, match="No such file"):
        AudioLoader().duration(tmp_path / "missing.wav")


def test_duration_corrupt_media_raises_called_process_error(tmp_path: Path) -> None:
    path = tmp_path / "corrupt.wav"
    path.write_bytes(b"this is not audio")

    with pytest.raises(subprocess.CalledProcessError):
        AudioLoader().duration(path)


def test_duration_without_ffprobe_falls_back_to_the_decoded_length(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = write_tone(tmp_path / "tone.wav")
    real_ffmpeg = shutil.which("ffmpeg")
    assert real_ffmpeg is not None
    monkeypatch.setattr(
        shutil, "which", lambda name: real_ffmpeg if name == "ffmpeg" else None
    )

    assert AudioLoader(sample_rate=8000).duration(path) == pytest.approx(0.5, abs=0.01)


@pytest.mark.parametrize("probe_output", [b"", b"  \n", b"N/A\n", b"junk\n", b"-1\n", b"nan\n"])
def test_duration_with_an_unusable_probe_output_falls_back_to_the_decoded_length(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, probe_output: bytes
) -> None:
    # ffprobe can report an empty or `N/A` format duration for otherwise
    # decodable files; that must not surface as a bare ValueError from
    # `float(...)`. The loader falls back to the decoded length instead.
    path = write_tone(tmp_path / "tone.wav")

    def fake_run(command: list[str], **_kwargs: object) -> subprocess.CompletedProcess[bytes]:
        if "ffprobe" in command[0]:
            return subprocess.CompletedProcess(command, 0, stdout=probe_output)
        silence = np.zeros(4000, dtype=np.float32)
        return subprocess.CompletedProcess(command, 0, stdout=silence.tobytes())

    monkeypatch.setattr(subprocess, "run", fake_run)

    assert AudioLoader(sample_rate=8000).duration(path) == pytest.approx(0.5)


def test_missing_ffmpeg_fails_at_construction(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: None)

    with pytest.raises(RuntimeError, match="FFmpeg was not found on PATH"):
        AudioLoader()


def test_load_corrupt_media_raises_called_process_error(tmp_path: Path) -> None:
    path = tmp_path / "corrupt.wav"
    path.write_bytes(b"this is not audio")

    with pytest.raises(subprocess.CalledProcessError):
        AudioLoader().load(path)
