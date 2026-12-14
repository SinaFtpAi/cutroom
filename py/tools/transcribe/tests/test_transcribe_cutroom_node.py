"""Tests for the transcribe bridge operation (task P2.07).

The gemini path is exercised with a recorded response: the engine's
network call is replaced by a canned transcript, so no API key and no
network are needed. The local path is exercised at the ``cli.App``
boundary, which is where the request's ``local`` engine becomes the
Taraneh engine.
"""

# cutroom_py ships no py.typed marker; see cutroom_node.py.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import io
import json
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

from cutroom_py.node import run
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse

from transcribe import cutroom_node
from transcribe.cli import App
from transcribe.cutroom_node import TranscribeRequest, main, transcribe_handler
from transcribe.engines.gemini import GeminiTranscriber
from transcribe.transcript import Segment, Transcript, Word

if TYPE_CHECKING:
    import pytest


def _request(
    tmp_path: Path,
    params: dict[str, Any] | None = None,
    inputs: dict[str, str] | None = None,
) -> BridgeRequest:
    """Build one transcribe bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        params: Operation params; empty (all defaults) when omitted.
        inputs: Input name to path; the audio input when omitted.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    if inputs is None:
        source = tmp_path / "take.wav"
        source.write_bytes(b"fake audio")
        inputs = {"audio": str(source)}
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="transcribe",
        params=params or {},
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _recorded_transcript(engine: str, model: str, source: str = "take.wav") -> Transcript:
    """Build the canned transcript every fake engine answers with.

    Args:
        engine: Engine name the fake reports.
        model: Model name the fake reports.
        source: Source file name the fake reports.

    Returns:
        A one-segment transcript with one word.
    """
    return Transcript(
        source=source,
        engine=engine,
        model=model,
        duration=2.0,
        segments=(Segment(start=0.0, end=1.5, words=(Word("سلام", 0.1, 0.9),)),),
    )


def test_gemini_handler_writes_transcript_and_moves_it_from_tmp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run the recorded gemini reply through the handler into ``out_dir``.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the gemini engine.
    """
    seen: list[str] = []

    def fake_transcribe(engine: GeminiTranscriber, path: Path) -> Transcript:
        seen.append(engine.model)
        return _recorded_transcript("gemini", engine.model)

    monkeypatch.setattr(GeminiTranscriber, "transcribe", fake_transcribe)
    request = _request(tmp_path, {"engine": "gemini", "model": "recorded/model"})

    result = transcribe_handler(TranscribeRequest(engine="gemini", model="recorded/model"), request)

    assert seen == ["recorded/model"]
    output_path = Path(result.outputs["transcript"])
    assert output_path == tmp_path / "out" / "transcript.json"
    assert not (tmp_path / "tmp" / "transcript.json").exists()
    document = json.loads(output_path.read_text(encoding="utf-8"))
    assert document["engine"] == "gemini"
    assert document["model"] == "recorded/model"
    assert document["segments"][0]["words"][0]["text"] == "سلام"
    assert document["words"][0]["text"] == "سلام"
    assert result.findings == []


def test_local_handler_maps_to_the_taraneh_engine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pass engine ``local`` to the app as its taraneh engine on a GPU host.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the app boundary.
    """
    seen: list[tuple[str, str | None]] = []

    def fake_run(
        app: App, source: Path, output: Path, engine: str, model: str | None = None
    ) -> Transcript:
        seen.append((engine, model))
        transcript = _recorded_transcript(
            "taraneh", "areffarhadi/Taraneh-WLarge", source=source.name
        )
        transcript.write_json(output)
        return transcript

    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: True)
    monkeypatch.setattr(App, "run", fake_run)
    request = _request(tmp_path, {"engine": "local"})

    result = transcribe_handler(TranscribeRequest(engine="local"), request)

    assert seen == [("taraneh", None)]
    document = json.loads((tmp_path / "out" / "transcript.json").read_text(encoding="utf-8"))
    assert document["engine"] == "taraneh"
    assert result.outputs == {"transcript": str(tmp_path / "out" / "transcript.json")}


def test_local_cuda_without_gpu_falls_back_to_cpu_when_allowed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Select the cpu device when cuda was asked for but no GPU answers.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the GPU probe and the app.
    """
    seen_devices: list[str] = []

    def fake_run(
        app: App, source: Path, output: Path, engine: str, model: str | None = None
    ) -> Transcript:
        seen_devices.append(app._settings.device)
        transcript = _recorded_transcript("taraneh", "model", source=source.name)
        transcript.write_json(output)
        return transcript

    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: False)
    monkeypatch.setattr(App, "run", fake_run)
    request = _request(tmp_path, {"engine": "local", "device": "cuda"})

    result = transcribe_handler(
        TranscribeRequest(engine="local", device="cuda", allowCpuFallback=True), request
    )

    assert seen_devices == ["cpu"]
    assert [finding.code for finding in result.findings] == ["CR-W2103"]
    assert [finding.severity.value for finding in result.findings] == ["warning"]
    assert result.findings[0].data is not None
    assert result.findings[0].data["reason"] == "gpu-unavailable-fallback"


def test_local_cuda_without_gpu_is_an_error_when_cpu_fallback_is_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Refuse the run instead of silently changing the requested device.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the GPU probe.
    """
    called = False

    def fake_run(
        app: App, source: Path, output: Path, engine: str, model: str | None = None
    ) -> Transcript:
        nonlocal called
        called = True
        return _recorded_transcript("taraneh", "model", source=source.name)

    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: False)
    monkeypatch.setattr(App, "run", fake_run)
    request = _request(tmp_path, {"engine": "local", "device": "cuda"})

    result = transcribe_handler(
        TranscribeRequest(engine="local", device="cuda", allowCpuFallback=False), request
    )

    assert called is False
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2103"]
    assert [finding.severity.value for finding in result.findings] == ["error"]


def test_local_auto_without_gpu_resolves_to_cpu(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Resolve ``device auto`` to the CPU when no GPU is visible (P8.03).

    The default install has no CUDA wheels, so an unresolved ``auto``
    would hand a device name the engine cannot honour; the handler must
    resolve it to ``cpu`` itself, with no fallback warning because the
    caller never asked for CUDA.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the GPU probe and the app.
    """
    seen_devices: list[str] = []

    def fake_run(
        app: App, source: Path, output: Path, engine: str, model: str | None = None
    ) -> Transcript:
        seen_devices.append(app._settings.device)
        transcript = _recorded_transcript("taraneh", "model", source=source.name)
        transcript.write_json(output)
        return transcript

    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: False)
    monkeypatch.setattr(App, "run", fake_run)
    request = _request(tmp_path, {"engine": "local", "device": "auto"})

    result = transcribe_handler(TranscribeRequest(engine="local", device="auto"), request)

    assert seen_devices == ["cpu"]
    assert result.findings == []
    assert result.outputs == {"transcript": str(tmp_path / "out" / "transcript.json")}


def test_local_auto_with_gpu_resolves_to_cuda(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Resolve ``device auto`` to CUDA when a GPU is visible, like depth/segment.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the GPU probe and the app.
    """
    seen_devices: list[str] = []

    def fake_run(
        app: App, source: Path, output: Path, engine: str, model: str | None = None
    ) -> Transcript:
        seen_devices.append(app._settings.device)
        transcript = _recorded_transcript("taraneh", "model", source=source.name)
        transcript.write_json(output)
        return transcript

    monkeypatch.setattr(cutroom_node, "_gpu_available", lambda: True)
    monkeypatch.setattr(App, "run", fake_run)
    request = _request(tmp_path, {"engine": "local", "device": "auto"})

    result = transcribe_handler(TranscribeRequest(engine="local", device="auto"), request)

    assert seen_devices == ["cuda"]
    assert result.findings == []


def test_missing_audio_input_is_an_error_finding(tmp_path: Path) -> None:
    """Report the missing input port instead of raising.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    request = _request(tmp_path, {"engine": "gemini"}, inputs={})

    result = transcribe_handler(TranscribeRequest(engine="gemini"), request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2101"]
    assert [finding.severity.value for finding in result.findings] == ["error"]
    assert result.findings[0].data is not None
    assert result.findings[0].data["reason"] == "missing-input"


def test_a_model_for_the_local_engine_is_an_error_finding(tmp_path: Path) -> None:
    """Reject a gemini-only model override on the local engine.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    request = _request(tmp_path, {"engine": "local", "model": "some/model"})

    result = transcribe_handler(TranscribeRequest(engine="local", model="some/model"), request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2102"]
    assert [finding.severity.value for finding in result.findings] == ["error"]


def test_a_device_for_the_gemini_engine_is_an_error_finding(tmp_path: Path) -> None:
    """Reject a local-only device on the cloud engine.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    request = _request(tmp_path, {"engine": "gemini", "device": "cpu"})

    result = transcribe_handler(TranscribeRequest(engine="gemini", device="cpu"), request)

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2102"]
    assert [finding.severity.value for finding in result.findings] == ["error"]


def test_run_round_trips_one_request_to_one_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for patching the gemini engine.
        capsys: Pytest fixture capturing the process output streams.
    """

    def fake_transcribe(engine: GeminiTranscriber, path: Path) -> Transcript:
        return _recorded_transcript("gemini", engine.model)

    monkeypatch.setattr(GeminiTranscriber, "transcribe", fake_transcribe)
    request = _request(tmp_path, {"engine": "gemini"})
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("transcribe", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"transcript": str(tmp_path / "out" / "transcript.json")}
    lines = capsys.readouterr().err.splitlines()
    assert lines
    assert json.loads(lines[0])["operation"] == "transcribe"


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


def test_main_with_extra_arguments_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse extra arguments with exit 2, like the missing-argument case.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main(["transcribe", "extra"]) == 2
    assert capsys.readouterr().out == ""


def test_importing_the_node_module_loads_no_ml_stack() -> None:
    """Import the bridge module without torch entering the process.

    Schema generation imports this module on machines that may have no
    GPU stack installed at all, so heavy imports stay inside the handler.
    """
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import transcribe.cutroom_node, sys; print('torch' in sys.modules)",
        ],
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "False"
