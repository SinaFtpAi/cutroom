"""Tests for the music ``build`` bridge operation (task P6.02)."""

import io
import json
import re
import shutil
import subprocess
import wave
from pathlib import Path

import numpy as np
import pytest
from music.analysis import (
    _STFT_BLOCK_FRAMES,
    _STFT_HOP,
    _STFT_WINDOW,
    _spectral_flux,
    decode_mono,
    onset_peak_times,
)
from music.cutroom_node import (
    DECODE_CODE,
    MISSING_INPUT_CODE,
    NO_GRID_CODE,
    SECTION_CODE,
    BuildRequest,
    _hits_document,
    build_handler,
    main,
)
from music.grid import LoopPlan, fit_beat_grid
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


def _slow_beat_wav(path: Path) -> Path:
    """Write a 0.66 s beat wav with kick on beats and hats on half beats.

    The half-beat spacing (0.33 s) sits inside the fit's tempo range, so
    only the combined kick-plus-snare parity can tell the true beat from its
    subdivision; a fit that lands on 0.33 s renders eighth-note bars.

    Args:
        path: Wav path to write (16-bit PCM mono).

    Returns:
        The same path, for chaining.
    """
    period = 0.66
    phase = 0.3
    duration = phase + 16 * period + 0.4
    samples = np.zeros(int(duration * SAMPLE_RATE), dtype=np.float64)
    rng = np.random.default_rng(11)
    for beat in range(16):
        at = phase + beat * period
        start = int(at * SAMPLE_RATE)
        window = int(0.09 * SAMPLE_RATE)
        envelope = np.exp(-np.arange(window) / (0.025 * SAMPLE_RATE))
        burst = np.sin(2 * np.pi * 55 * np.arange(window) / SAMPLE_RATE) * envelope
        samples[start : start + window] += burst
        click_window = int(0.02 * SAMPLE_RATE)
        samples[start : start + click_window] += (
            rng.normal(0.0, 0.4, click_window)
            * np.exp(-np.arange(click_window) / (0.005 * SAMPLE_RATE))
        )
        hat_start = int((at + period / 2) * SAMPLE_RATE)
        samples[hat_start : hat_start + click_window] += (
            rng.normal(0.0, 0.3, click_window)
            * np.exp(-np.arange(click_window) / (0.005 * SAMPLE_RATE))
        )
    pcm = np.clip(samples * 32767, -32768, 32767).astype(np.int16)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    return path


def _offbeat_hat_wav(path: Path) -> Path:
    """Write a wav whose sharp onsets sit on hat offbeats, kicks on beats.

    The 7 kHz hat clicks on every half beat are the loudest, sharpest
    onsets, so the onset fit lands its phase on the hats, half a beat
    from the true beats. The kicks are smooth Hann-windowed 55 Hz
    bursts centred on the true beats: gradual enough that their flux
    does not win the fit, present enough that the under-120 Hz band
    reads them strongly on the true beats and not on the hats. Only
    the half-beat phase-shift recovery in the bridge can put the grid
    back on the kicks.

    Args:
        path: Wav path to write (16-bit PCM mono).

    Returns:
        The same path, for chaining.
    """
    period = 0.48
    phase = 0.3
    duration = phase + 16 * period + 0.4
    samples = np.zeros(int(duration * SAMPLE_RATE), dtype=np.float64)
    for beat in range(16):
        start = int((phase + beat * period) * SAMPLE_RATE)
        window = int(0.09 * SAMPLE_RATE)
        kick_time = np.arange(window) / SAMPLE_RATE
        samples[start : start + window] += (
            0.7 * np.sin(2 * np.pi * 55 * kick_time) * np.hanning(window)
        )
        hat_start = int((phase + (beat + 0.5) * period) * SAMPLE_RATE)
        hat_window = int(0.02 * SAMPLE_RATE)
        hat_time = np.arange(hat_window) / SAMPLE_RATE
        samples[hat_start : hat_start + hat_window] += (
            np.sin(2 * np.pi * 7000 * hat_time) * np.exp(-hat_time / 0.005)
        )
    pcm = np.clip(samples * 32767, -32768, 32767).astype(np.int16)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    return path


def _probe_duration_seconds(path: Path) -> float:
    """Read a container duration in seconds via ffprobe or ffmpeg.

    Args:
        path: Media file to probe.

    Returns:
        The container duration in seconds.

    Raises:
        AssertionError: When neither tool reports a duration.
    """
    ffprobe = shutil.which("ffprobe")
    if ffprobe is not None:
        result = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "csv=p=0",
                str(path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 0 and result.stdout.strip():
            return float(result.stdout.strip())
    result = subprocess.run(
        [ffmpeg, "-i", str(path)],
        capture_output=True,
        text=True,
        check=False,
    )
    match = re.search(r"Duration: (\d+):(\d+):(\d+\.\d+)", result.stderr)
    if match is None:
        msg = f"no duration reported for {path}: {result.stderr[-200:]}"
        raise AssertionError(msg)
    hours, minutes, seconds = (float(part) for part in match.groups())
    return hours * 3600 + minutes * 60 + seconds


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


def test_build_handler_recovers_slow_beats_despite_half_beat_hats(tmp_path: Path) -> None:
    """A 0.66 s beat with hats on every half beat fits 0.66 s, not 0.33 s."""
    source = _slow_beat_wav(tmp_path / "slow.wav")
    params = BuildRequest(
        section_start_seconds=0.0, duration_seconds=3 * 4 * 0.66, beats_per_bar=4
    )
    request = _request(tmp_path, source, {})

    result = build_handler(params, request)

    assert result.findings == []
    hits = json.loads(Path(result.outputs["hits"]).read_text(encoding="utf-8"))
    assert hits["beat_s"] == pytest.approx(0.66, abs=0.001)
    assert hits["bars"] == 3
    kick_frames = [row[0] for row in hits["kicks"]]
    for beat in (0, 4, 8):
        expected = round(beat * 0.66 * 30)
        assert any(abs(frame - expected) <= 1 for frame in kick_frames), kick_frames


def test_build_handler_recovers_true_beats_from_hat_offbeats(tmp_path: Path) -> None:
    """A fit landing on hat offbeats is shifted half a beat onto the kicks.

    The premise is pinned first (the raw onset fit phase sits half a
    beat from the true kicks), so the build assertions below can only
    pass through the phase-shift recovery: without it the bed would
    start on a hat and no kick would land on a planned beat frame.
    """
    source = _offbeat_hat_wav(tmp_path / "offbeat.wav")
    peaks = onset_peak_times(
        decode_mono(source, section_start=0.0, section_end=None), SAMPLE_RATE
    )
    raw_grid = fit_beat_grid(peaks, beats_per_bar=4)
    half_beat_offset = (raw_grid.phase_seconds - 0.3) % 0.48
    assert raw_grid.period_seconds == pytest.approx(0.48, abs=0.001)
    assert half_beat_offset == pytest.approx(0.24, abs=0.03)

    params = BuildRequest(
        section_start_seconds=0.0, duration_seconds=3 * 4 * 0.48, beats_per_bar=4
    )
    request = _request(tmp_path, source, {})

    result = build_handler(params, request)

    assert result.findings == []
    hits = json.loads(Path(result.outputs["hits"]).read_text(encoding="utf-8"))
    assert hits["beat_s"] == pytest.approx(0.48, abs=0.001)
    kick_frames = [row[0] for row in hits["kicks"]]
    for beat in (0, 4, 8):
        expected = round(beat * 0.48 * 30)
        assert any(abs(frame - expected) <= 1 for frame in kick_frames), kick_frames


def test_build_handler_stretched_bed_holds_target_duration_and_last_downbeat(
    tmp_path: Path,
) -> None:
    """A speed != 1 bed probes at the target length with its last downbeat on grid.

    The target (2.51 source bars) rounds to 3 whole bars, so the
    stretch speed is about 1.195, not 1. The picked section is one
    bar looped across three seams with a 200 ms bed-time crossfade;
    the probed duration and the final downbeat kick only land right
    when the seam overlap is the stretched tail, not the raw source
    crossfade.
    """
    source = _synthetic_wav(tmp_path / "track.wav")
    duration = 2.51 * 4 * PERIOD
    expected_speed = (3 * 4 * PERIOD) / duration
    params = BuildRequest(
        section_start_seconds=PHASE - 0.1,
        section_end_seconds=PHASE + 4 * PERIOD,
        duration_seconds=duration,
        beats_per_bar=4,
        crossfade_seconds=0.2,
    )
    request = _request(tmp_path, source, {})

    result = build_handler(params, request)

    assert result.findings == []
    bed_path = Path(result.outputs["bed"])
    hits = json.loads(Path(result.outputs["hits"]).read_text(encoding="utf-8"))
    assert hits["speed"] == pytest.approx(expected_speed, abs=0.01)
    assert hits["beat_s"] == pytest.approx(PERIOD / expected_speed, abs=0.001)
    assert _probe_duration_seconds(bed_path) == pytest.approx(duration, abs=0.05)
    kick_frames = [row[0] for row in hits["kicks"]]
    expected_last_downbeat = round(8 * hits["beat_s"] * 30)
    assert any(
        abs(frame - expected_last_downbeat) <= 1 for frame in kick_frames
    ), kick_frames


def test_build_handler_reports_a_section_end_beyond_the_file(tmp_path: Path) -> None:
    """An end past EOF is a section error, not a silently shortened bed."""
    source = _synthetic_wav(tmp_path / "track.wav")
    params = BuildRequest(section_start_seconds=0.0, section_end_seconds=999.0)
    request = _request(tmp_path, source, {})

    result = build_handler(params, request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [SECTION_CODE]


def test_build_handler_reports_a_section_start_beyond_the_file(tmp_path: Path) -> None:
    """A start past EOF is a section error, not a misleading no-grid error."""
    source = _synthetic_wav(tmp_path / "track.wav")
    params = BuildRequest(section_start_seconds=999.0, section_end_seconds=1005.0)
    request = _request(tmp_path, source, {})

    result = build_handler(params, request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [SECTION_CODE]


def test_build_handler_reports_a_sub_bar_section(tmp_path: Path) -> None:
    """Six beats of an eight-beat bar cannot loop: a section finding."""
    source = _synthetic_wav(tmp_path / "track.wav")
    params = BuildRequest(
        section_start_seconds=PHASE,
        section_end_seconds=PHASE + 6 * PERIOD,
        beats_per_bar=8,
    )
    request = _request(tmp_path, source, {})

    result = build_handler(params, request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [SECTION_CODE]


def test_build_handler_reports_an_undecodable_input(tmp_path: Path) -> None:
    """Bytes ffmpeg cannot decode are a decode finding, never a crash."""
    broken = tmp_path / "broken.wav"
    broken.write_text("this is not audio", encoding="utf-8")
    request = _request(tmp_path, broken, {})

    result = build_handler(BuildRequest(), request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [DECODE_CODE]


def test_hits_document_keeps_a_strong_final_beat(tmp_path: Path) -> None:
    """The last beat counts even when decoded length floors just below it.

    The bed holds a whole number of bars by construction, so the beat
    count comes from bars times beats per bar (the kit iterates exactly
    that range); deriving it from a float length quotient can drop the
    final beat when the quotient lands just below the integer.
    """
    period = 0.48
    beat_count = 8
    duration = beat_count * period - 0.01
    samples = np.zeros(int(duration * SAMPLE_RATE), dtype=np.float64)
    for beat in range(beat_count):
        start = int(beat * period * SAMPLE_RATE)
        window = int(0.09 * SAMPLE_RATE)
        envelope = np.exp(-np.arange(window) / (0.025 * SAMPLE_RATE))
        amplitude = 1.0 if beat == beat_count - 1 else 0.6
        samples[start : start + window] += (
            amplitude
            * np.sin(2 * np.pi * 55 * np.arange(window) / SAMPLE_RATE)
            * envelope
        )
    bed_path = tmp_path / "bed.wav"
    pcm = np.clip(samples * 32767, -32768, 32767).astype(np.int16)
    with wave.open(str(bed_path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    plan = LoopPlan(
        section_start_seconds=0.0,
        section_end_seconds=duration,
        bars=2,
        speed=1.0,
        loops=1,
        crossfade_seconds=0.01,
        duration_seconds=None,
        beat_period_seconds=period,
        bar_period_seconds=4 * period,
    )
    params = BuildRequest(beats_per_bar=4, fps=30.0)

    hits = _hits_document(bed_path, plan, params)

    kick_frames = [row[0] for row in hits["kicks"]]  # type: ignore[union-attr]
    expected_last = round((beat_count - 1) * period * 30)
    assert any(abs(frame - expected_last) <= 1 for frame in kick_frames), kick_frames


def test_spectral_flux_diffs_across_the_block_boundary() -> None:
    """The first frame of a later STFT block diffs against the previous block.

    Chunking bounds the transform's transient copies, but the flux at
    a block boundary must still be the positive log-magnitude step
    from the last frame of the previous block, or onsets landing
    exactly on a boundary would vanish or double.
    """
    rng = np.random.default_rng(5)
    frame_count = _STFT_BLOCK_FRAMES + 3
    sample_count = (frame_count - 1) * _STFT_HOP + _STFT_WINDOW
    samples = rng.normal(0.0, 1.0, sample_count).astype(np.float32)

    flux = _spectral_flux(samples)

    assert len(flux) == frame_count
    assert flux[0] == 0.0
    window = np.hanning(_STFT_WINDOW)

    def log_magnitude(frame: int) -> np.ndarray:
        start = frame * _STFT_HOP
        segment = samples[start : start + _STFT_WINDOW] * window
        return np.log1p(np.abs(np.fft.rfft(segment)))

    boundary = _STFT_BLOCK_FRAMES
    expected = float(
        np.sum(np.maximum(log_magnitude(boundary) - log_magnitude(boundary - 1), 0.0))
    )
    assert flux[boundary] == pytest.approx(expected)


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and nothing on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main([]) == 2
    assert capsys.readouterr().out == ""
