"""Tests for the align bridge operation (task P2.08): `align` -> `words.json`.

The model backend is replaced by `tests/fakes.FakeBackend` through the
handler's `_make_backend` seam, and the windowed envelope check runs
against synthetic samples through a fake `AudioLoader`, so no GPU, model
weights or FFmpeg run here. The
real round trip is the @real test in `packages/nodes/test/align.real.test.ts`.
"""

# cutroom_py ships no py.typed marker; see cutroom_node.py.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import io
import json
import subprocess
import sys
from typing import TYPE_CHECKING, Any

import numpy as np
from cutroom_py.node import run
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse

import align.envelope as envelope_module
from align import cutroom_node
from align.audio import AudioLoader, Samples
from align.contracts import WordTiming
from align.cutroom_node import AlignRequest, align_handler, main
from fakes import FakeBackend

if TYPE_CHECKING:
    from pathlib import Path

    import pytest

SAMPLE_RATE = 16000


def write_transcript(path: Path, segments: list[dict[str, Any]]) -> Path:
    """Writes one transcript JSON file from segment dicts (words nested and flat)."""
    words = [word for segment in segments for word in segment["words"]]
    data = {
        "source": "take.wav",
        "engine": "taraneh",
        "model": "test",
        "duration": 10.0,
        "segments": segments,
        "words": words,
    }
    path.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    return path


def segment(start: float, end: float, words: list[tuple[str, float, float]]) -> dict[str, Any]:
    """Builds one segment dict from (text, start, end) word tuples."""
    return {
        "start": start,
        "end": end,
        "text": " ".join(word[0] for word in words),
        "words": [{"text": text, "start": s, "end": e} for text, s, e in words],
    }


def request(
    tmp_path: Path,
    params: dict[str, Any] | None = None,
    inputs: dict[str, str] | None = None,
) -> BridgeRequest:
    """Builds one align bridge request rooted in a pytest temp directory."""
    if inputs is None:
        audio = tmp_path / "take.wav"
        audio.write_bytes(b"fake audio")
        transcript = write_transcript(
            tmp_path / "transcript.json",
            [segment(1.0, 2.0, [("سلام", 1.0, 1.2), ("ایمان", 1.3, 1.5)])],
        )
        inputs = {"audio": str(audio), "transcript": str(transcript)}
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="align",
        params=params or {},
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def patch_backend(monkeypatch: pytest.MonkeyPatch, backend: FakeBackend) -> None:
    """Routes the handler's backend factory and windowed envelope check to fakes."""
    monkeypatch.setattr(cutroom_node, "_make_backend", lambda _settings: backend)
    monkeypatch.setattr(
        cutroom_node, "check_word_onsets_in_file", lambda _words, _path, **_kw: []
    )


def read_words(tmp_path: Path) -> dict[str, Any]:
    """Reads the handler's `words.json` from the out directory."""
    document: dict[str, Any] = json.loads(
        (tmp_path / "out" / "words.json").read_text(encoding="utf-8")
    )
    return document


def test_handler_writes_words_json_from_tmp_and_moves_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_backend(monkeypatch, FakeBackend())
    req = request(tmp_path)

    result = align_handler(AlignRequest(), req)

    assert result.outputs == {"words": str(tmp_path / "out" / "words.json")}
    assert not (tmp_path / "tmp" / "words.json").exists()
    assert result.findings == []
    document = read_words(tmp_path)
    flat = document["words"]
    assert [(w["text"], w["start"], w["end"]) for w in flat] == [
        ("سلام", 0.5, 0.6),
        ("ایمان", 0.6, 0.7),
    ]
    for word in flat:
        assert word["confidence"] == 0.9
        assert word["aligned"] is True
        assert word["zero_length"] is False
        assert word["unsupported_segment"] is False
    nested = document["segments"][0]["words"]
    assert nested == flat


def test_zero_length_word_is_flagged_and_keeps_its_times(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_backend(monkeypatch, FakeBackend(unplaced=frozenset({"ایمان"})))
    transcript = write_transcript(
        tmp_path / "transcript.json",
        [segment(1.0, 2.0, [("سلام", 1.0, 1.2), ("ایمان", 1.5, 1.5)])],
    )
    req = request(
        tmp_path,
        inputs={
            "audio": str(tmp_path / "take.wav"),
            "transcript": str(transcript),
        },
    )
    (tmp_path / "take.wav").write_bytes(b"fake audio")

    result = align_handler(AlignRequest(), req)

    assert result.findings == []
    words = read_words(tmp_path)["words"]
    unplaced = words[1]
    assert (unplaced["start"], unplaced["end"]) == (1.5, 1.5)
    assert unplaced["confidence"] is None
    assert unplaced["aligned"] is False
    assert unplaced["zero_length"] is True
    assert unplaced["unsupported_segment"] is False
    assert words[0]["zero_length"] is False


def test_unsupported_segment_words_are_flagged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_backend(monkeypatch, FakeBackend(score=0.05))
    req = request(tmp_path)

    result = align_handler(AlignRequest(), req)

    assert result.findings == []
    words = read_words(tmp_path)["words"]
    assert [(w["start"], w["end"]) for w in words] == [(1.0, 1.2), (1.3, 1.5)]
    for word in words:
        assert word["aligned"] is False
        assert word["confidence"] is None
        assert word["unsupported_segment"] is True


class LateBackend(FakeBackend):
    """Places every word at a fixed late slot, whatever the window."""

    def align_words(self, words: Any, start: float, end: float) -> list[WordTiming | None]:
        """Records the call and places each word at 3.5 s."""
        self.calls.append((tuple(words), start, end))
        return [WordTiming(3.5, 3.8, 0.9) for _word in words]


class RecordingWindowLoader(AudioLoader):
    """Serves envelope windows from synthetic samples; a whole decode fails the test."""

    def __init__(self, samples: Samples) -> None:
        """Keeps the synthetic samples and records every decode requested."""
        self._samples = samples
        self.sample_rate = SAMPLE_RATE
        self.load_calls = 0
        self.window_calls: list[tuple[float, float]] = []

    def load(self, path: Path) -> Samples:
        """Fails the test: the handler must never whole-decode for the envelope."""
        del path
        self.load_calls += 1
        msg = "whole-file decode used for the envelope check"
        raise AssertionError(msg)

    def load_window(self, path: Path, start_seconds: float, end_seconds: float) -> Samples:
        """Records the window and returns that slice of the synthetic samples."""
        del path
        self.window_calls.append((start_seconds, end_seconds))
        start = round(start_seconds * SAMPLE_RATE)
        end = round(end_seconds * SAMPLE_RATE)
        return self._samples[start:end].copy()


def test_handler_reports_a_word_late_after_a_long_pause_without_a_whole_decode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The real windowed envelope check runs here, against a loader whose
    # whole-file `load` raises: if the handler decoded the take to check
    # onsets, this test would error instead of reporting CR-W5101.
    patch_backend(monkeypatch, LateBackend())
    monkeypatch.setattr(
        cutroom_node,
        "check_word_onsets_in_file",
        envelope_module.check_word_onsets_in_file,
    )
    samples = np.zeros(6 * SAMPLE_RATE, dtype=np.float32)
    samples[2 * SAMPLE_RATE :] = 0.5  # voice from 2.0 s, after 2 s of silence
    loader = RecordingWindowLoader(samples)
    monkeypatch.setattr(envelope_module, "AudioLoader", lambda: loader)
    transcript = write_transcript(tmp_path / "late.json", [segment(3.0, 4.0, [("سلام", 3.0, 3.2)])])
    audio = tmp_path / "take.wav"
    audio.write_bytes(b"fake audio")
    req = request(tmp_path, inputs={"audio": str(audio), "transcript": str(transcript)})

    result = align_handler(AlignRequest(), req)

    assert result.outputs == {"words": str(tmp_path / "out" / "words.json")}
    assert [finding.code for finding in result.findings] == ["CR-W5101"]
    finding = result.findings[0]
    assert finding.severity.value == "warning"
    assert finding.data is not None
    assert finding.data["word_text"] == "سلام"
    assert finding.data["late_by_seconds"] > 0.3
    assert loader.load_calls == 0
    # One bounded window ending at the placed word (3.5-3.8 s): pre-roll
    # before it, and the tail of the 6 s file is never decoded.
    assert loader.window_calls == [(0.5, 3.8)]


def test_missing_audio_input_is_an_error_finding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_backend(monkeypatch, FakeBackend())
    transcript = write_transcript(tmp_path / "t.json", [segment(1.0, 2.0, [("سلام", 1.0, 1.2)])])
    req = request(tmp_path, inputs={"transcript": str(transcript)})

    result = align_handler(AlignRequest(), req)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E5102"]
    assert result.findings[0].data is not None
    assert result.findings[0].data["input"] == "audio"


def test_missing_transcript_input_is_an_error_finding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_backend(monkeypatch, FakeBackend())
    audio = tmp_path / "take.wav"
    audio.write_bytes(b"fake audio")
    req = request(tmp_path, inputs={"audio": str(audio)})

    result = align_handler(AlignRequest(), req)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E5102"]
    assert result.findings[0].data is not None
    assert result.findings[0].data["input"] == "transcript"


def test_auto_device_resolves_to_cpu_even_when_a_gpu_is_available(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # CPU-first (P8.05, factory section 8): `auto` is the registry default
    # device, which is the CPU; a GPU is used only when a preset asks for
    # `cuda` explicitly. The bench (P8.02) may refine this later.
    seen_devices: list[str] = []

    def make_backend(settings: Any) -> FakeBackend:
        seen_devices.append(settings.runtime.device)
        return FakeBackend()

    patch_backend(monkeypatch, FakeBackend())
    monkeypatch.setattr(cutroom_node, "_make_backend", make_backend)
    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: True)
    req = request(tmp_path, {"device": "auto"})

    result = align_handler(AlignRequest(device="auto"), req)

    assert seen_devices == ["cpu"]
    assert result.findings == []
    assert result.outputs == {"words": str(tmp_path / "out" / "words.json")}


def test_cuda_without_gpu_falls_back_to_cpu_when_allowed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_backend(monkeypatch, FakeBackend())
    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: False)
    req = request(tmp_path, {"device": "cuda"})

    result = align_handler(AlignRequest(device="cuda"), req)

    assert [finding.code for finding in result.findings] == ["CR-W5103"]
    assert result.outputs == {"words": str(tmp_path / "out" / "words.json")}


def test_cuda_without_gpu_is_an_error_when_cpu_fallback_is_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    backend = FakeBackend()
    patch_backend(monkeypatch, backend)
    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: False)
    req = request(tmp_path, {"device": "cuda", "allowCpuFallback": False})

    result = align_handler(AlignRequest(device="cuda", allow_cpu_fallback=False), req)

    assert backend.loaded == []
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E5103"]


def test_run_round_trips_one_request_to_one_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_backend(monkeypatch, FakeBackend())
    req = request(tmp_path)
    stdin = io.StringIO(req.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("align", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"words": str(tmp_path / "out" / "words.json")}
    assert (tmp_path / "out" / "words.json").exists()


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert main([]) == 2
    assert capsys.readouterr().out == ""


def test_main_with_extra_arguments_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert main(["align", "extra"]) == 2
    assert capsys.readouterr().out == ""


def test_importing_the_node_module_loads_no_ml_stack() -> None:
    """Import the bridge module without torch/transformers entering the process."""
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import align.cutroom_node, sys; "
                "print('torch' in sys.modules, 'transformers' in sys.modules)"
            ),
        ],
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "False False"
