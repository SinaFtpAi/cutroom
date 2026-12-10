"""Tests for the voiceenhance ``enhance`` bridge operation (task P2.09)."""

import io
import subprocess
import sys
import types
from pathlib import Path
from typing import ClassVar

import pytest
import voiceenhance.cutroom_node as cutroom_node
from pydantic import ValidationError
from voiceenhance.cutroom_node import EnhanceRequest, enhance_handler, main
from voiceenhance.enhance import EnhanceReport, enhance_file

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]


class FakeEnhancementRun:
    """Records one enhancement run and writes a stand-in enhanced file."""

    def __init__(self) -> None:
        """Start with no run recorded."""
        self.source: Path | None = None
        self.output: Path | None = None
        self.model: str | None = None

    def __call__(self, source: Path, output: Path, model: str) -> EnhanceReport:
        """Record the run, write the output and report fake measurements.

        Args:
            source: Audio path the handler asked to enhance.
            output: Path the enhanced file must be written to.
            model: Model name the handler asked for.

        Returns:
            A report with fixed fake timing and peak values.
        """
        self.source = source
        self.output = output
        self.model = model
        output.write_bytes(b"fake-enhanced-audio")
        return EnhanceReport(seconds=1.5, peak_vram_gib=0.25)


def _request(tmp_path: Path, audio_path: Path | None) -> BridgeRequest:
    """Build one enhance bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        audio_path: Audio path, or None for a request with no inputs.

    Returns:
        A request asking to enhance the audio with the default model.
    """
    inputs = {"audio": str(audio_path)} if audio_path is not None else {}
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="enhance",
        params={},
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _audio_file(tmp_path: Path) -> Path:
    """Write a stand-in audio file the fake enhancement never really reads.

    Args:
        tmp_path: Pytest temp directory holding the audio file.

    Returns:
        The audio file path.
    """
    path = tmp_path / "take.wav"
    path.write_bytes(b"fake-audio")
    return path


def test_enhance_handler_writes_enhanced_wav(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Enhance into tmp_dir, move enhanced.wav out and report its path.

    Args:
        tmp_path: Pytest temp directory for the audio and folders.
        monkeypatch: Pytest fixture replacing the enhancement runner.
    """
    fake = FakeEnhancementRun()
    monkeypatch.setattr(cutroom_node, "_run_enhancement", fake)
    audio_path = _audio_file(tmp_path)
    request = _request(tmp_path, audio_path)

    result = enhance_handler(EnhanceRequest(), request)

    output_path = Path(result.outputs["enhanced"])
    assert output_path == tmp_path / "out" / "enhanced.wav"
    assert output_path.read_bytes() == b"fake-enhanced-audio"
    assert not (tmp_path / "tmp" / "enhanced.wav").exists()
    assert result.findings == []
    assert fake.source == audio_path
    assert fake.output == tmp_path / "tmp" / "enhanced.wav"
    assert fake.model == "MossFormer2_SE_48K"


def test_enhance_request_defaults_to_the_mossformer_model() -> None:
    """The default model is the MossFormer2_SE_48K the Studio script used."""
    assert EnhanceRequest().model == "MossFormer2_SE_48K"


def test_enhance_request_rejects_an_empty_model() -> None:
    """An empty model name is a validation error, never a silent default."""
    with pytest.raises(ValidationError):
        EnhanceRequest(model="")


def test_enhance_handler_without_the_audio_input_raises(tmp_path: Path) -> None:
    """A request without the audio input is a clear handler error.

    Args:
        tmp_path: Pytest temp directory for the folders.
    """
    request = _request(tmp_path, None)

    with pytest.raises(ValueError, match="audio"):
        enhance_handler(EnhanceRequest(), request)


def test_run_enhance_round_trips_one_request_to_one_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Dispatching one stdin request writes one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the audio and folders.
        monkeypatch: Pytest fixture replacing the enhancement runner.
    """
    fake = FakeEnhancementRun()
    monkeypatch.setattr(cutroom_node, "_run_enhancement", fake)
    request = _request(tmp_path, _audio_file(tmp_path))
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("enhance", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.tool_version == "0.1.0"
    assert response.outputs == {"enhanced": str(tmp_path / "out" / "enhanced.wav")}
    assert (tmp_path / "out" / "enhanced.wav").read_bytes() == b"fake-enhanced-audio"


def test_run_enhance_without_audio_fails_with_one_error_finding(tmp_path: Path) -> None:
    """A request with no audio input returns exit 1 and a CR-E2001 finding.

    Args:
        tmp_path: Pytest temp directory for the folders.
    """
    request = _request(tmp_path, None)
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("enhance", stdin=stdin, stdout=stdout)

    assert code == 1
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is False
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == ["CR-E2001"]


def test_importing_the_node_does_not_load_the_ml_stack() -> None:
    """Schema generation imports the node without torch or ClearVoice."""
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys, voiceenhance.cutroom_node; "
                "prefixes = ('torch.', 'clearvoice'); "
                "loaded = [n for n in sys.modules if n == 'torch' or n.startswith(prefixes)]; "
                "assert not loaded, loaded"
            ),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


class _FakeCuda:
    """Stand-in for ``torch.cuda`` reporting no GPU allocation."""

    @staticmethod
    def is_available() -> bool:
        """Report that no CUDA device is available.

        Returns:
            False, so the peak allocation reads as zero.
        """
        return False

    @staticmethod
    def max_memory_allocated() -> int:
        """Report zero allocated bytes.

        Returns:
            0.
        """
        return 0


class _FakeClearVoice:
    """Records ClearVoice construction and writes stand-in output files."""

    last_model_names: ClassVar[list[str]] = []
    last_input_path: str | None = None

    def __init__(self, *, task: str, model_names: list[str]) -> None:
        """Record the requested task and model names.

        Args:
            task: ClearVoice task name.
            model_names: Model names the caller requested.
        """
        assert task == "speech_enhancement"
        _FakeClearVoice.last_model_names = list(model_names)

    def __call__(self, *, input_path: str, online_write: bool) -> str:
        """Record the input path and return a stand-in enhanced signal.

        Args:
            input_path: Source wav path.
            online_write: Whether ClearVoice should write files itself.

        Returns:
            A sentinel signal object name.
        """
        assert online_write is False
        _FakeClearVoice.last_input_path = input_path
        return "fake-signal"

    def write(self, output: str, *, output_path: str) -> None:
        """Write the stand-in enhanced bytes to the output path.

        Args:
            output: Sentinel signal from the call above.
            output_path: Destination wav path.
        """
        assert output == "fake-signal"
        Path(output_path).write_bytes(b"fake-enhanced-audio")


def test_enhance_file_uses_clearvoice_with_the_requested_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Enhance one wav through ClearVoice with fake ML modules injected.

    The checkpoints folder is redirected to the temp directory, and the
    working directory is restored afterwards even though enhancement
    must run from the cache folder.

    Args:
        tmp_path: Pytest temp directory for inputs, cache and output.
        monkeypatch: Pytest fixture inserting fake ML modules.
    """
    fake_torch = types.ModuleType("torch")
    fake_torch.__dict__.update({"cuda": _FakeCuda()})
    fake_clearvoice = types.ModuleType("clearvoice")
    fake_clearvoice.__dict__.update({"ClearVoice": _FakeClearVoice})
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "clearvoice", fake_clearvoice)
    cache_dir = tmp_path / "cache"
    monkeypatch.setattr("voiceenhance.enhance.CACHE_DIR", cache_dir)
    source = _audio_file(tmp_path)
    output = tmp_path / "enhanced.wav"
    cwd_before = Path.cwd()

    report = enhance_file(source, output, "MossFormer2_SE_48K")

    assert output.read_bytes() == b"fake-enhanced-audio"
    assert _FakeClearVoice.last_model_names == ["MossFormer2_SE_48K"]
    assert _FakeClearVoice.last_input_path == str(source.resolve())
    assert report.peak_vram_gib == 0.0
    assert report.seconds >= 0.0
    assert Path.cwd() == cwd_before
    assert cache_dir.is_dir()


def test_enhance_file_missing_input_raises_before_loading_models(
    tmp_path: Path,
) -> None:
    """A missing source file fails before any model import is attempted.

    Args:
        tmp_path: Pytest temp directory used as the fake cache parent.
    """
    with pytest.raises(FileNotFoundError, match="input not found"):
        enhance_file(tmp_path / "missing.wav", tmp_path / "out.wav", "MossFormer2_SE_48K")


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
    assert main(["enhance", "extra"]) == 2
    assert capsys.readouterr().out == ""
