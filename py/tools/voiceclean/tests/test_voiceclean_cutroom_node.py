"""Tests for the voiceclean ``clean`` bridge operation (task P2.09)."""

import io
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest
import voiceclean.cutroom_node as cutroom_node
from pydantic import ValidationError
from voiceclean.cutroom_node import CleanRequest, clean_handler, main

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]

ProgressCallback = Callable[[int, int], None]


class FakePipelineRun:
    """Records one pipeline run and writes a stand-in cleaned file."""

    def __init__(self) -> None:
        """Start with no run recorded."""
        self.source: Path | None = None
        self.output: Path | None = None
        self.loudnorm: bool | None = None

    def __call__(
        self,
        source: Path,
        output: Path,
        *,
        loudnorm: bool,
        progress: ProgressCallback | None,
    ) -> None:
        """Record the run, report one finished chunk and write the output.

        Args:
            source: Audio path the handler asked to clean.
            output: Path the cleaned file must be written to.
            loudnorm: Whether loudness normalization was requested.
            progress: Handler progress callback, called once.
        """
        self.source = source
        self.output = output
        self.loudnorm = loudnorm
        output.write_bytes(b"fake-clean-audio")
        if progress is not None:
            progress(1, 1)


def _request(tmp_path: Path, audio_path: Path | None) -> BridgeRequest:
    """Build one clean bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        audio_path: Audio path, or None for a request with no inputs.

    Returns:
        A request asking to clean the audio with loudnorm on.
    """
    inputs = {"audio": str(audio_path)} if audio_path is not None else {}
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="clean",
        params={"loudnorm": True},
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _audio_file(tmp_path: Path) -> Path:
    """Write a stand-in audio file the fake pipeline never really reads.

    Args:
        tmp_path: Pytest temp directory holding the audio file.

    Returns:
        The audio file path.
    """
    path = tmp_path / "take.wav"
    path.write_bytes(b"fake-audio")
    return path


def test_clean_handler_writes_clean_wav_through_the_pipeline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run the pipeline into tmp_dir, move clean.wav out and report its path.

    Args:
        tmp_path: Pytest temp directory for the audio and folders.
        monkeypatch: Pytest fixture replacing the pipeline runner.
    """
    fake = FakePipelineRun()
    monkeypatch.setattr(cutroom_node, "_run_pipeline", fake)
    audio_path = _audio_file(tmp_path)
    request = _request(tmp_path, audio_path)

    result = clean_handler(CleanRequest(loudnorm=True), request)

    output_path = Path(result.outputs["cleaned"])
    assert output_path == tmp_path / "out" / "clean.wav"
    assert output_path.read_bytes() == b"fake-clean-audio"
    assert not (tmp_path / "tmp" / "clean.wav").exists()
    assert result.findings == []
    assert fake.source == audio_path
    assert fake.output == tmp_path / "tmp" / "clean.wav"
    assert fake.loudnorm is True


def test_clean_request_defaults_loudnorm_off() -> None:
    """Loudness normalization stays off unless the params turn it on."""
    assert CleanRequest().loudnorm is False


def test_clean_request_rejects_unknown_params() -> None:
    """A misspelled param is a validation error, never silently ignored."""
    with pytest.raises(ValidationError):
        CleanRequest.model_validate({"loudnormd": True})


def test_clean_handler_without_the_audio_input_raises(tmp_path: Path) -> None:
    """A request without the audio input is a clear handler error.

    Args:
        tmp_path: Pytest temp directory for the folders.
    """
    request = _request(tmp_path, None)

    with pytest.raises(ValueError, match="audio"):
        clean_handler(CleanRequest(), request)


def test_run_clean_round_trips_one_request_to_one_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Dispatching one stdin request writes one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the audio and folders.
        monkeypatch: Pytest fixture replacing the pipeline runner.
    """
    fake = FakePipelineRun()
    monkeypatch.setattr(cutroom_node, "_run_pipeline", fake)
    request = _request(tmp_path, _audio_file(tmp_path))
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("clean", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.tool_version == "0.1.0"
    assert response.outputs == {"cleaned": str(tmp_path / "out" / "clean.wav")}
    assert (tmp_path / "out" / "clean.wav").read_bytes() == b"fake-clean-audio"
    assert fake.loudnorm is True


def test_run_clean_without_audio_fails_with_one_error_finding(tmp_path: Path) -> None:
    """A request with no audio input returns exit 1 and a CR-E2001 finding.

    Args:
        tmp_path: Pytest temp directory for the folders.
    """
    request = _request(tmp_path, None)
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("clean", stdin=stdin, stdout=stdout)

    assert code == 1
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is False
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == ["CR-E2001"]


def test_importing_the_node_does_not_load_the_ml_stack() -> None:
    """Schema generation imports the node module without torch or DeepFilterNet."""
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys, voiceclean.cutroom_node; "
                "prefixes = ('torch.', 'torchaudio', 'df.'); "
                "loaded = [n for n in sys.modules if n == 'torch' or n.startswith(prefixes)]; "
                "assert not loaded, loaded"
            ),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and nothing on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main([]) == 2
    assert capsys.readouterr().out == ""


def test_main_with_extra_arguments_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse extra arguments with exit 2 and nothing on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main(["clean", "extra"]) == 2
    assert capsys.readouterr().out == ""
