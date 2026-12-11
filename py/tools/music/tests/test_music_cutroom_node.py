"""Tests for the music ``build`` bridge operation (task P6.02)."""

import io
import json
import shutil
import subprocess
import wave
from pathlib import Path

import numpy as np
import pytest
from music.cutroom_node import (
    MISSING_INPUT_CODE,
    NO_GRID_CODE,
    BuildRequest,
    build_handler,
    main,
)
from pydantic import ValidationError

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]

ffmpeg = shutil.which("ffmpeg")
pytestmark = pytest.mark.skipif(ffmpeg is None, reason="ffmpeg is not on PATH")

SAMPLE_RATE = 22050
PERIOD = 0.48004
PHASE = 0.37


def _synthetic_wav(path: Path) -> Path:
    """Write a click/kick/snare wav at the recorded 0.48004 s beat family.

    Args:
        path: Wav path to write (16-bit PCM mono).

    Returns:
        The same path, for chaining.
    """
    duration = PHASE + 16 * PERIOD + 0.4
    samples = np.zeros(int(duration * SAMPLE_RATE), dtype=np.float64)
    rng = np.random.default_rng(7)
    for beat in range(16):
        at = PHASE + beat * PERIOD
        start = int(at * SAMPLE_RATE)
        window = int(0.09 * SAMPLE_RATE)
        envelope = np.exp(-np.arange(window) / (0.025 * SAMPLE_RATE))
        if beat % 4 == 0:
            burst = np.sin(2 * np.pi * 55 * np.arange(window) / SAMPLE_RATE) * envelope
        elif beat % 2 == 1:
            burst = rng.normal(0.0, 0.6, window) * envelope
        else:
            burst = np.sin(2 * np.pi * 55 * np.arange(window) / SAMPLE_RATE) * envelope * 0.25
        samples[start : start + window] += burst
    # A steady click on every beat so the onset grid has a peak per beat.
    for beat in range(16):
        at = PHASE + beat * PERIOD
        start = int(at * SAMPLE_RATE)
        window = int(0.02 * SAMPLE_RATE)
        samples[start : start + window] += (
            rng.normal(0.0, 0.4, window) * np.exp(-np.arange(window) / (0.005 * SAMPLE_RATE))
        )
    pcm = np.clip(samples * 32767, -32768, 32767).astype(np.int16)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    return path


def _request(tmp_path: Path, audio_path: Path | None, params: dict[str, object]) -> BridgeRequest:
    """Build one build bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        audio_path: Audio path, or None for a request with no inputs.
        params: Operation params for the request.

    Returns:
        A request asking to build the bed over the `audio` input.
    """
    inputs = {"audio": str(audio_path)} if audio_path is not None else {}
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="build",
        params=params,
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def test_build_request_defaults_match_the_kit_values() -> None:
    """Defaults carry the kit crossfade and kick threshold, at 30 fps."""
    request = BuildRequest()

    assert request.section_start_seconds == 0.0
    assert request.beats_per_bar == 4
    assert request.crossfade_seconds == pytest.approx(0.010)
    assert request.kick_threshold == pytest.approx(0.3)
    assert request.fps == pytest.approx(30.0)


def test_build_request_rejects_unknown_params_and_reversed_section() -> None:
    """Unknown keys and a reversed section are validation errors."""
    with pytest.raises(ValidationError):
        BuildRequest.model_validate({"sectionStartSecondsd": 1.0})
    with pytest.raises(ValidationError):
        BuildRequest.model_validate(
            {"sectionStartSeconds": 5.0, "sectionEndSeconds": 2.0}
        )


def test_build_handler_writes_bed_and_hits_on_the_measured_grid(tmp_path: Path) -> None:
    """The bed loops whole bars and hits land within 1 frame of the kicks."""
    source = _synthetic_wav(tmp_path / "track.wav")
    params = BuildRequest(section_start_seconds=0.0, duration_seconds=4 * PERIOD * 3)
    request = _request(tmp_path, source, {})

    result = build_handler(params, request)

    bed_path = Path(result.outputs["bed"])
    hits_path = Path(result.outputs["hits"])
    assert bed_path == tmp_path / "out" / "bed.wav"
    assert hits_path == tmp_path / "out" / "music-hits.json"
    assert bed_path.stat().st_size > 0
    assert result.findings == []
    hits = json.loads(hits_path.read_text(encoding="utf-8"))
    # Unstretched target: 3 bars of 4 beats at the source period.
    assert hits["beat_s"] == pytest.approx(PERIOD, abs=0.001)
    kick_frames = [row[0] for row in hits["kicks"]]
    # Bed bar one starts at frame 0; kicks sit on every downbeat of 3 bars.
    expected_frames = [round(beat * PERIOD * 30) for beat in (0, 4, 8)]
    for expected in expected_frames:
        assert any(abs(frame - expected) <= 1 for frame in kick_frames), kick_frames
    probe = subprocess.run(
        [ffmpeg, "-i", str(bed_path), "-f", "null", "-"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert "Duration: 00:00:" in probe.stderr or "time=" in probe.stderr


def test_build_handler_without_the_audio_input_reports_the_missing_input(
    tmp_path: Path,
) -> None:
    """A request with no audio input is one error finding and no outputs."""
    result = build_handler(BuildRequest(), _request(tmp_path, None, {}))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [MISSING_INPUT_CODE]


def test_build_handler_reports_a_track_with_no_beat_grid(tmp_path: Path) -> None:
    """A silent track fails with the no-grid finding, never a guessed tempo."""
    silent = tmp_path / "silent.wav"
    with wave.open(str(silent), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(np.zeros(SAMPLE_RATE * 2, dtype=np.int16).tobytes())
    params = BuildRequest(section_start_seconds=0.0)
    request = _request(tmp_path, silent, {})

    result = build_handler(params, request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [NO_GRID_CODE]


def test_run_build_round_trips_one_request_to_one_response(tmp_path: Path) -> None:
    """Dispatching one stdin request writes one stdout response with exit 0."""
    source = _synthetic_wav(tmp_path / "track.wav")
    request = _request(
        tmp_path,
        source,
        {
            "sectionStartSeconds": 0.0,
            "durationSeconds": 3 * 4 * PERIOD,
            "beatsPerBar": 4,
            "crossfadeSeconds": 0.01,
            "kickThreshold": 0.3,
            "fps": 30.0,
        },
    )
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("build", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert set(response.outputs) == {"bed", "hits"}
    assert Path(response.outputs["hits"]).exists()


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and nothing on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main([]) == 2
    assert capsys.readouterr().out == ""
