"""Tests for the taraneh-ct2-int8 CPU engine and convert operation (P8.04).

The engine decodes Taraneh-WLarge with CTranslate2 int8 on the CPU and
keeps the forced-alignment word times, so its transcript has the same
shape as the taraneh engine's. The convert operation turns an HF
checkpoint into that int8 copy once and records its sha256 in
``scripts/models.json``. All model libraries are faked: these tests pin
the wiring (compute type, threads, routing, records), not the weights.
"""

from __future__ import annotations

import hashlib
import json
import sys
import types
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import pytest
from pydantic import ValidationError

from conftest import FakeDetector, FakeEngine
from transcribe import cli
from transcribe.config import DEFAULT_CONFIG, Settings, SettingsLoader, TaranehSettings
from transcribe.ct2model import (
    ConversionRecord,
    convert_checkpoint,
    find_models_json,
    merge_model_record,
)
from transcribe.cutroom_node import TranscribeRequest, _local_engine_name, transcribe_handler
from transcribe.engines.ct2decode import Ct2WhisperDecoder
from transcribe.engines.taraneh import TaranehEngine
from transcribe.segmenter import Span
from transcribe.transcript import Word

if TYPE_CHECKING:
    from transcribe.audio import Samples

MODEL_BYTES = b"converted-int8-weights"


class WritingConverter:
    """Fake converter: writes a complete checkpoint with known weights."""

    def __init__(self, *, fail: bool = False) -> None:
        """Remembers whether the conversion should fail."""
        self.fail = fail
        self.calls: list[tuple[str, Path, str]] = []

    def __call__(self, checkpoint: str, out_dir: Path, quantization: str) -> None:
        """Records the call, then writes the required files (or raises)."""
        self.calls.append((checkpoint, out_dir, quantization))
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "model.bin").write_bytes(MODEL_BYTES)
        if self.fail:
            msg = "out of memory"
            raise RuntimeError(msg)
        for name in ("tokenizer.json", "preprocessor_config.json"):
            (out_dir / name).write_text("x", encoding="utf-8")


def _taraneh_settings(**overrides: Any) -> TaranehSettings:
    """Builds valid taraneh settings, with per-test overrides."""
    values: dict[str, Any] = {
        "repo_url": "https://example.invalid/repo.git",
        "commit": "abc1234",
        "model": "Taraneh-WLarge",
        "backend": "auto",
        "compute_type": "float16",
        "batch_size": 8,
    }
    values.update(overrides)
    return TaranehSettings(**values)


def _settings() -> Settings:
    """Loads the shipped settings for factory and routing tests."""
    return SettingsLoader(DEFAULT_CONFIG).load()


@pytest.fixture(autouse=True)
def _no_recorded_int8_hash(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keeps the engine off the repo's real scripts/models.json.

    The fake checkpoints here write no real weights, so the recorded
    hash would never match; hash tests point the seam at their own file.
    """
    import transcribe.engines.taraneh_ct2_int8 as int8_module

    monkeypatch.setattr(int8_module, "models_json_path", lambda: None)


@pytest.mark.parametrize(
    ("kind", "requested", "expected"),
    [
        ("cpu", "int8", "int8"),
        ("cpu", "float16", "float32"),
        ("cpu", "float32", "float32"),
        ("cuda", "float16", "float16"),
        ("cuda", "int8", "int8"),
    ],
)
def test_decoder_compute_type(kind: str, requested: str, expected: str) -> None:
    """Keep int8 on the CPU; only float16 is upcast there (it is slow)."""
    assert Ct2WhisperDecoder._effective_compute_type(kind, requested) == expected


def test_decoder_loads_int8_on_cpu_with_the_configured_threads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The CTranslate2 model receives int8 and the node's thread share."""
    captured: dict[str, Any] = {}

    class FakeWhisper:
        def __init__(self, _path: str, **kwargs: Any) -> None:
            captured.update(kwargs)

    fake_processor = types.SimpleNamespace(
        tokenizer=types.SimpleNamespace(convert_tokens_to_ids=lambda tokens: [1] * len(tokens)),
        feature_extractor=object(),
    )
    fake_transformers = types.ModuleType("transformers")
    fake_transformers.WhisperProcessor = types.SimpleNamespace(  # type: ignore[attr-defined]
        from_pretrained=lambda _path: fake_processor
    )
    fake_ct2 = types.ModuleType("ctranslate2")
    fake_ct2.get_cuda_device_count = lambda: 0  # type: ignore[attr-defined]
    fake_ct2.models = types.SimpleNamespace(Whisper=FakeWhisper)  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ctranslate2", fake_ct2)
    monkeypatch.setitem(sys.modules, "transformers", fake_transformers)

    Ct2WhisperDecoder(tmp_path, "cpu", "int8", batch_size=1, threads=4)

    assert captured["device"] == "cpu"
    assert captured["compute_type"] == "int8"
    assert captured["intra_threads"] == 4


def test_convert_checkpoint_records_the_model_bin_sha256(tmp_path: Path) -> None:
    """Converting writes the int8 folder and hashes its model.bin."""
    converter = WritingConverter()

    record = convert_checkpoint(
        "areffarhadi/Taraneh-WLarge",
        tmp_path,
        "int8",
        engine_id="taraneh-ct2-int8",
        converter=converter,
    )

    assert converter.calls[0][2] == "int8"
    assert record.quantization == "int8"
    assert record.sha256 == hashlib.sha256(MODEL_BYTES).hexdigest()
    assert record.model_dir == tmp_path / "ct2" / "areffarhadi--Taraneh-WLarge-int8"
    assert "tokenizer.json" in record.files
    assert "preprocessor_config.json" in record.files


def test_convert_checkpoint_failure_raises(tmp_path: Path) -> None:
    """A failed conversion is an error here, not a silent fallback."""
    with pytest.raises(RuntimeError, match="conversion failed"):
        convert_checkpoint(
            "org/Model",
            tmp_path,
            "int8",
            engine_id="taraneh-ct2-int8",
            converter=WritingConverter(fail=True),
        )


def test_merge_model_record_creates_then_replaces_by_id(tmp_path: Path) -> None:
    """models.json gains one entry per engine id, replaced on reconversion."""
    target = tmp_path / "models.json"
    first = ConversionRecord(
        engine_id="taraneh-ct2-int8",
        checkpoint="org/Model",
        quantization="int8",
        model_dir=tmp_path / "model",
        sha256="a" * 64,
        files=("model.bin",),
    )
    other = ConversionRecord(
        engine_id="other-engine",
        checkpoint="org/Other",
        quantization="int8",
        model_dir=tmp_path / "other",
        sha256="b" * 64,
        files=("model.bin",),
    )
    replaced = ConversionRecord(
        engine_id="taraneh-ct2-int8",
        checkpoint="org/Model",
        quantization="int8",
        model_dir=tmp_path / "model",
        sha256="c" * 64,
        files=("model.bin",),
    )

    merge_model_record(target, first.to_dict())
    merge_model_record(target, other.to_dict())
    merge_model_record(target, replaced.to_dict())

    document = json.loads(target.read_text(encoding="utf-8"))
    assert [entry["id"] for entry in document["models"]] == ["other-engine", "taraneh-ct2-int8"]
    taraneh = document["models"][1]
    assert taraneh["sha256"] == "c" * 64
    assert taraneh["quantization"] == "int8"
    assert taraneh["file"] == "model.bin"
    # The repo's Prettier gate must accept the generated file, so a file
    # list that fits the print width stays on the key's line.
    assert '"files": ["model.bin"]' in target.read_text(encoding="utf-8")


def test_merge_model_record_breaks_a_file_list_that_overflows(tmp_path: Path) -> None:
    """A long file list goes multi-line, still as valid JSON."""
    target = tmp_path / "models.json"
    entry = ConversionRecord(
        engine_id="taraneh-ct2-int8",
        checkpoint="org/Model",
        quantization="int8",
        model_dir=tmp_path / "model",
        sha256="a" * 64,
        files=tuple(f"file-{index}-with-a-long-name.json" for index in range(6)),
    )

    merge_model_record(target, entry.to_dict())

    text = target.read_text(encoding="utf-8")
    assert '"files": [\n' in text
    assert json.loads(text)["models"][0]["files"] == list(entry.files)


def test_find_models_json_walks_up_to_the_repo_scripts_folder(tmp_path: Path) -> None:
    """The default models.json sits in scripts/ next to packages/."""
    (tmp_path / "scripts").mkdir()
    (tmp_path / "packages").mkdir()
    deep = tmp_path / "py" / "tools" / "transcribe" / "src"
    deep.mkdir(parents=True)

    assert find_models_json(deep) == tmp_path / "scripts" / "models.json"
    assert find_models_json(Path("/definitely-not-a-cutroom-repo")) is None


def test_int8_engine_forces_cpu_int8_settings_and_its_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The int8 engine reuses the taraneh aligner on CPU int8 settings."""
    from transcribe.engines.taraneh_ct2_int8 import TaranehCt2Int8Engine

    captured: dict[str, Any] = {}

    def fake_base_init(
        self: TaranehEngine, settings: TaranehSettings, device: str, cache_dir: Path
    ) -> None:
        captured["settings"] = settings
        captured["device"] = device
        captured["cache_dir"] = cache_dir
        self._settings = settings
        self._device = device
        self._cache_dir = cache_dir
        self._ct2 = None
        self._ct2_checked = False

    monkeypatch.setattr(TaranehEngine, "__init__", fake_base_init)

    engine = TaranehCt2Int8Engine(_taraneh_settings(threads=3), "cuda", tmp_path)

    assert engine.name == "taraneh-ct2-int8"
    assert captured["device"] == "cpu"
    assert captured["settings"].compute_type == "int8"
    assert captured["settings"].backend == "ct2"
    assert captured["settings"].threads == 3


def test_int8_engine_decoder_uses_int8_checkpoint_and_threads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decoder is built from the int8 folder on CPU with its threads."""
    import transcribe.engines.taraneh_ct2_int8 as int8_module

    captured: dict[str, Any] = {}

    class FakeDecoder:
        def __init__(
            self, model_dir: Path, device: str, compute_type: str, batch: int, threads: int = 0
        ) -> None:
            captured.update(
                model_dir=model_dir,
                device=device,
                compute_type=compute_type,
                batch=batch,
                threads=threads,
            )

        def decode(self, clips: list[Samples]) -> list[str]:
            return [""] * len(clips)

    class FakeCheckpoint:
        def __init__(self, checkpoint: str, cache_dir: Path, quantization: str) -> None:
            captured["checkpoint"] = checkpoint
            captured["quantization"] = quantization
            self._cache_dir = cache_dir

        def ensure(self) -> Path:
            return self._cache_dir / "ct2" / "cp-int8"

    def fake_base_init(
        self: TaranehEngine, settings: TaranehSettings, device: str, cache_dir: Path
    ) -> None:
        self._settings = settings
        self._device = device
        self._cache_dir = cache_dir
        self._ct2 = None
        self._ct2_checked = False
        self._spec = {"checkpoint": "areffarhadi/Taraneh-WLarge"}

    monkeypatch.setattr(TaranehEngine, "__init__", fake_base_init)
    monkeypatch.setattr(int8_module, "Ct2Checkpoint", FakeCheckpoint)
    monkeypatch.setattr(int8_module, "Ct2WhisperDecoder", FakeDecoder)

    engine = int8_module.TaranehCt2Int8Engine(_taraneh_settings(threads=5), "auto", tmp_path)
    decoder = engine._ct2_decoder()

    assert decoder is not None
    assert captured["checkpoint"] == "areffarhadi/Taraneh-WLarge"
    assert captured["quantization"] == "int8"
    assert captured["device"] == "cpu"
    assert captured["compute_type"] == "int8"
    assert captured["threads"] == 5


def _patch_int8_engine_base(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stubs the taraneh base init so int8 decoder tests need no checkout."""

    def fake_base_init(
        self: TaranehEngine, settings: TaranehSettings, device: str, cache_dir: Path
    ) -> None:
        self._settings = settings
        self._device = device
        self._cache_dir = cache_dir
        self._ct2 = None
        self._ct2_checked = False
        self._spec = {"checkpoint": "areffarhadi/Taraneh-WLarge"}

    monkeypatch.setattr(TaranehEngine, "__init__", fake_base_init)


def test_int8_engine_auto_converts_a_missing_checkpoint_on_first_decode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A missing folder is converted by ensure() on first use (float-path contract)."""
    import transcribe.engines.taraneh_ct2_int8 as int8_module

    ensured: list[tuple[str, str]] = []
    built: list[Path] = []

    class FakeCheckpoint:
        def __init__(self, checkpoint: str, cache_dir: Path, quantization: str) -> None:
            self._checkpoint = checkpoint
            self._quantization = quantization
            self._cache_dir = cache_dir

        def ensure(self) -> Path:
            # Stands in for ensure() converting the missing folder.
            ensured.append((self._checkpoint, self._quantization))
            return self._cache_dir / "ct2" / "cp-int8"

    class FakeDecoder:
        def __init__(
            self, model_dir: Path, device: str, compute_type: str, batch: int, threads: int = 0
        ) -> None:
            built.append(model_dir)

    _patch_int8_engine_base(monkeypatch)
    monkeypatch.setattr(int8_module, "Ct2Checkpoint", FakeCheckpoint)
    monkeypatch.setattr(int8_module, "Ct2WhisperDecoder", FakeDecoder)

    engine = int8_module.TaranehCt2Int8Engine(_taraneh_settings(), "cpu", tmp_path)
    engine._ct2_decoder()

    assert ensured == [("areffarhadi/Taraneh-WLarge", "int8")]
    assert built == [tmp_path / "ct2" / "cp-int8"]


def test_int8_engine_raises_typed_error_when_ensure_returns_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Failed auto-conversion raises the typed checkpoint error, not a bare RuntimeError.

    A second call must raise the same typed error: the failed attempt is
    cached, and the bridge must never see the generic CR-E2001 on a retry.
    """
    import transcribe.engines.taraneh_ct2_int8 as int8_module
    from transcribe.engines.taraneh_ct2_int8 import Int8CheckpointMissingError

    built: list[Path] = []
    ensured: list[tuple[str, str]] = []

    class FakeCheckpoint:
        def __init__(self, checkpoint: str, cache_dir: Path, quantization: str) -> None:
            self._checkpoint = checkpoint
            self._quantization = quantization

        def ensure(self) -> Path | None:
            ensured.append((self._checkpoint, self._quantization))
            return None

    class FakeDecoder:
        def __init__(self, model_dir: Path, *args: Any, **kwargs: Any) -> None:
            built.append(model_dir)

    _patch_int8_engine_base(monkeypatch)
    monkeypatch.setattr(int8_module, "Ct2Checkpoint", FakeCheckpoint)
    monkeypatch.setattr(int8_module, "Ct2WhisperDecoder", FakeDecoder)

    engine = int8_module.TaranehCt2Int8Engine(_taraneh_settings(), "cpu", tmp_path)

    with pytest.raises(Int8CheckpointMissingError) as excinfo:
        engine._ct2_decoder()

    assert isinstance(excinfo.value, RuntimeError)
    assert excinfo.value.message == (
        "taraneh-ct2-int8 needs its converted checkpoint, but creating it failed."
    )
    assert excinfo.value.hint == (
        "Run `transcribe convert` to create or repair the int8 checkpoint, then run again."
    )
    assert built == []

    # The failed conversion is cached: the retry re-raises the typed
    # error without converting again.
    with pytest.raises(Int8CheckpointMissingError) as retry:
        engine._ct2_decoder()

    assert retry.value.hint == excinfo.value.hint
    assert ensured == [("areffarhadi/Taraneh-WLarge", "int8")]
    assert built == []


def test_handler_maps_missing_int8_checkpoint_to_cr_e2111(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The handler reports the typed checkpoint error as CR-E2111 with its remedy."""
    from transcribe.engines.taraneh_ct2_int8 import Int8CheckpointMissingError

    def failing_run(
        app: cli.App, source: Path, output: Path, engine: str, model: str | None = None
    ) -> Any:
        raise Int8CheckpointMissingError

    monkeypatch.setattr(cli.App, "run", failing_run)

    result = transcribe_handler(
        TranscribeRequest(engine="local", device="cpu"), _bridge_request(tmp_path, "cpu")
    )

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2111"]
    finding = result.findings[0]
    assert finding.severity.value == "error"
    assert finding.message == (
        "taraneh-ct2-int8 needs its converted checkpoint, but creating it failed."
    )
    assert finding.hint == (
        "Run `transcribe convert` to create or repair the int8 checkpoint, then run again."
    )
    assert finding.data == {"reason": "int8-checkpoint-missing", "engine": "taraneh"}


def test_factory_builds_the_int8_engine(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The factory maps the engine name to the int8 engine class."""
    import transcribe.engines.taraneh_ct2_int8 as int8_module

    seen: list[tuple[TaranehSettings, str, Path]] = []

    class FakeInt8Engine:
        def __init__(self, settings: TaranehSettings, device: str, cache_dir: Path) -> None:
            seen.append((settings, device, cache_dir))

    monkeypatch.setattr(int8_module, "TaranehCt2Int8Engine", FakeInt8Engine)
    settings = _settings()

    cli.EngineFactory(settings).build("taraneh-ct2-int8")

    assert seen == [(settings.taraneh, settings.device, settings.cache_dir)]


class _Loader:
    sample_rate = 16_000

    def load(self, path: Path) -> Any:
        import numpy as np

        return np.zeros(16_000 * 2, dtype=np.float32)


class _Int8FakeEngine(FakeEngine):
    name = "taraneh-ct2-int8"
    model = "areffarhadi/Taraneh-WLarge"


@pytest.fixture
def int8_app(monkeypatch: pytest.MonkeyPatch) -> cli.App:
    """An app whose local engines are fakes, so run needs no weights."""
    import transcribe.vad

    monkeypatch.setattr(transcribe.vad, "SileroDetector", lambda *_a: FakeDetector([Span(0, 1)]))
    monkeypatch.setattr(cli, "AudioLoader", _Loader)
    monkeypatch.setattr(
        cli.EngineFactory,
        "build",
        lambda self, name: _Int8FakeEngine([(Word("سلام", 0.1, 0.4),)]),
    )
    return cli.App(_settings())


def test_app_run_writes_the_same_transcript_shape_for_int8(
    int8_app: cli.App, tmp_path: Path
) -> None:
    """The int8 engine writes the same words.json shape, with its name."""
    assert "taraneh-ct2-int8" in cli.App.ALL_ENGINES

    transcript = int8_app.run(Path("take.mov"), tmp_path / "take.json", "taraneh-ct2-int8")

    document = json.loads((tmp_path / "take.json").read_text(encoding="utf-8"))
    assert set(document) == {"source", "engine", "model", "duration", "segments", "words"}
    assert document["engine"] == "taraneh-ct2-int8"
    assert document["words"] == [{"text": "سلام", "start": 0.1, "end": 0.4}]
    assert transcript.engine == "taraneh-ct2-int8"


@pytest.mark.parametrize(
    ("device", "expected"),
    [
        ("cpu", "taraneh"),
        ("auto", "taraneh"),
        ("cuda", "taraneh"),
    ],
)
def test_local_engine_name_keeps_taraneh_until_int8_acceptance_passes(
    device: Literal["auto", "cpu", "cuda"], expected: str
) -> None:
    """The int8 engine is gated: no local device routes to it by default.

    P8.04 acceptance (WER within 1 point of float, at least 2x decode
    and end-to-end speed, passing bench entry) is unmeasured, so CPU
    and GPU local runs both keep the float taraneh engine.
    """
    assert _local_engine_name(TranscribeRequest(device=device)) == expected
    assert _local_engine_name(TranscribeRequest(engine="gemini")) == "gemini"


def _bridge_request(tmp_path: Path, device: str) -> Any:
    """Builds one local transcribe bridge request rooted in a temp folder."""
    from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest

    source = tmp_path / "take.wav"
    source.write_bytes(b"fake audio")
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="transcribe",
        params={"engine": "local", "device": device},
        inputs={"audio": str(source)},
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _patch_app_run(monkeypatch: pytest.MonkeyPatch, seen: list[str]) -> None:
    """Replaces App.run with a recorder that writes a valid transcript."""

    def fake_run(
        app: cli.App, source: Path, output: Path, engine: str, model: str | None = None
    ) -> Any:
        from transcribe.transcript import Segment, Transcript

        seen.append(engine)
        transcript = Transcript(
            source=source.name,
            engine=engine,
            model="areffarhadi/Taraneh-WLarge",
            duration=2.0,
            segments=(Segment(start=0.0, end=1.5, words=(Word("سلام", 0.1, 0.9),)),),
        )
        transcript.write_json(output)
        return transcript

    monkeypatch.setattr(cli.App, "run", fake_run)


@pytest.mark.parametrize(
    ("device", "expected"),
    [
        ("cpu", "taraneh"),
        ("auto", "taraneh"),
        ("cuda", "taraneh"),
    ],
)
def test_handler_local_run_engine_choice(
    device: Literal["auto", "cpu", "cuda"],
    expected: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The handler keeps taraneh for every local run until int8 passes @real."""
    seen: list[str] = []
    _patch_app_run(monkeypatch, seen)

    result = transcribe_handler(
        TranscribeRequest(engine="local", device=device), _bridge_request(tmp_path, device)
    )

    assert seen == [expected]
    assert result.outputs == {"transcript": str(tmp_path / "out" / "transcript.json")}


def test_app_convert_merges_the_record_into_models_json(
    int8_app: cli.App, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """App.convert records the converted model hash in models.json."""
    record = ConversionRecord(
        engine_id="taraneh-ct2-int8",
        checkpoint="areffarhadi/Taraneh-WLarge",
        quantization="int8",
        model_dir=tmp_path / "model",
        sha256="d" * 64,
        files=("model.bin", "tokenizer.json"),
    )
    seen: list[tuple[str, Path, str, str]] = []

    def fake_convert(
        checkpoint: str,
        cache_dir: Path,
        quantization: str,
        *,
        engine_id: str,
        converter: Any = None,
        **_kwargs: Any,
    ) -> ConversionRecord:
        seen.append((checkpoint, cache_dir, quantization, engine_id))
        return record

    monkeypatch.setattr(cli, "convert_checkpoint", fake_convert)
    target = tmp_path / "models.json"

    result = int8_app.convert(models_json=target)

    assert result.sha256 == "d" * 64
    assert seen[0][0] == "areffarhadi/Taraneh-WLarge"
    assert seen[0][2:] == ("int8", "taraneh-ct2-int8")
    document = json.loads(target.read_text(encoding="utf-8"))
    assert document["models"][0]["id"] == "taraneh-ct2-int8"
    assert document["models"][0]["sha256"] == "d" * 64


def test_cli_convert_prints_the_sha_and_writes_models_json(
    int8_app: cli.App,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """The convert CLI command converts once and prints the hash."""
    record = ConversionRecord(
        engine_id="taraneh-ct2-int8",
        checkpoint="areffarhadi/Taraneh-WLarge",
        quantization="int8",
        model_dir=tmp_path / "model",
        sha256="e" * 64,
        files=("model.bin",),
    )

    def fake_convert(*_args: Any, **_kwargs: Any) -> ConversionRecord:
        return record

    monkeypatch.setattr(cli, "convert_checkpoint", fake_convert)
    target = tmp_path / "models.json"

    assert cli.Cli(lambda settings: int8_app).main(["convert", "--models-json", str(target)]) == 0

    out = capsys.readouterr().out
    assert "e" * 64 in out
    assert json.loads(target.read_text(encoding="utf-8"))["models"][0]["sha256"] == "e" * 64


def test_shipped_config_selects_int8_engine_and_thread_share(tmp_path: Path) -> None:
    """The shipped config can name the int8 engine and its thread share."""
    text = DEFAULT_CONFIG.read_text(encoding="utf-8")
    selected = tmp_path / "selected.yaml"
    selected.write_text(text.replace("engine: taraneh\n", "engine: taraneh-ct2-int8\n"), "utf-8")

    settings = SettingsLoader(selected).load()

    assert settings.engine == "taraneh-ct2-int8"
    assert settings.taraneh.threads == 0

    bad = tmp_path / "bad.yaml"
    bad.write_text(text.replace("threads: 0", "threads: -1"), "utf-8")
    with pytest.raises(ValidationError):
        SettingsLoader(bad).load()


def _write_models_json(path: Path, digest: str) -> Path:
    """Writes a models.json recording ``digest`` for taraneh-ct2-int8."""
    merge_model_record(
        path,
        {"id": "taraneh-ct2-int8", "file": "model.bin", "sha256": digest},
    )
    return path


def _int8_engine_over(
    folder: Path, models_json: Path | None, monkeypatch: pytest.MonkeyPatch
) -> tuple[Any, list[Path]]:
    """An int8 engine whose ensure() returns ``folder``; returns it and the decoders built."""
    import transcribe.engines.taraneh_ct2_int8 as int8_module

    built: list[Path] = []

    class FakeCheckpoint:
        def __init__(self, checkpoint: str, cache_dir: Path, quantization: str) -> None:
            pass

        def ensure(self) -> Path:
            return folder

    class FakeDecoder:
        def __init__(self, model_dir: Path, *args: Any, **kwargs: Any) -> None:
            built.append(model_dir)

    _patch_int8_engine_base(monkeypatch)
    monkeypatch.setattr(int8_module, "Ct2Checkpoint", FakeCheckpoint)
    monkeypatch.setattr(int8_module, "Ct2WhisperDecoder", FakeDecoder)
    monkeypatch.setattr(int8_module, "models_json_path", lambda: models_json)
    engine = int8_module.TaranehCt2Int8Engine(_taraneh_settings(), "cpu", folder.parent)
    return engine, built


def test_int8_engine_refuses_a_tampered_model_bin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A model.bin whose sha256 differs from models.json raises the typed CR-E2111 error."""
    from transcribe.engines.taraneh_ct2_int8 import Int8CheckpointMissingError

    folder = tmp_path / "ct2" / "cp-int8"
    folder.mkdir(parents=True)
    (folder / "model.bin").write_bytes(b"tampered weights")
    recorded = hashlib.sha256(MODEL_BYTES).hexdigest()
    models_json = _write_models_json(tmp_path / "scripts" / "models.json", recorded)
    engine, built = _int8_engine_over(folder, models_json, monkeypatch)

    with pytest.raises(Int8CheckpointMissingError) as excinfo:
        engine._ct2_decoder()

    assert "does not match the sha256" in excinfo.value.message
    assert excinfo.value.hint.startswith("Delete the converted int8 checkpoint folder")
    assert built == []
    # The retry keeps the mismatch error, not the generic "creating it failed".
    with pytest.raises(Int8CheckpointMissingError) as retry:
        engine._ct2_decoder()
    assert retry.value is excinfo.value


def test_int8_engine_loads_a_model_bin_that_matches_its_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A matching model.bin loads, and the verified hash is cached in the sidecar."""
    folder = tmp_path / "ct2" / "cp-int8"
    folder.mkdir(parents=True)
    (folder / "model.bin").write_bytes(MODEL_BYTES)
    recorded = hashlib.sha256(MODEL_BYTES).hexdigest()
    models_json = _write_models_json(tmp_path / "scripts" / "models.json", recorded)
    engine, built = _int8_engine_over(folder, models_json, monkeypatch)

    engine._ct2_decoder()

    assert built == [folder]
    sidecar = json.loads((folder / ".verified-sha256").read_text(encoding="utf-8"))
    assert sidecar["sha256"] == recorded
    assert sidecar["size"] == len(MODEL_BYTES)


def test_int8_engine_skips_verification_without_a_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No models.json entry for the engine means no hash check (and no sidecar)."""
    folder = tmp_path / "ct2" / "cp-int8"
    folder.mkdir(parents=True)
    (folder / "model.bin").write_bytes(b"anything")
    models_json = tmp_path / "scripts" / "models.json"
    merge_model_record(models_json, {"id": "other-engine", "sha256": "0" * 64})
    engine, built = _int8_engine_over(folder, models_json, monkeypatch)

    engine._ct2_decoder()

    assert built == [folder]
    assert not (folder / ".verified-sha256").exists()


def test_cached_sha256_reuses_the_sidecar_until_size_or_mtime_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second check with an unchanged file reads no bytes; a rewrite re-hashes."""
    import os

    from transcribe import ct2model

    model_bin = tmp_path / "model.bin"
    model_bin.write_bytes(MODEL_BYTES)
    hashed: list[Path] = []
    real_sha256_file = ct2model.sha256_file

    def counting_sha256_file(path: Path) -> str:
        hashed.append(path)
        return real_sha256_file(path)

    monkeypatch.setattr(ct2model, "sha256_file", counting_sha256_file)

    first = ct2model.cached_sha256(model_bin)
    second = ct2model.cached_sha256(model_bin)
    assert first == second == hashlib.sha256(MODEL_BYTES).hexdigest()
    assert hashed == [model_bin]

    # Same size, new content and a new mtime: the sidecar no longer applies.
    model_bin.write_bytes(b"X" * len(MODEL_BYTES))
    stat = model_bin.stat()
    os.utime(model_bin, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
    third = ct2model.cached_sha256(model_bin)
    assert third == hashlib.sha256(b"X" * len(MODEL_BYTES)).hexdigest()
    assert hashed == [model_bin, model_bin]


def test_shipped_models_json_records_the_int8_hash() -> None:
    """The engine's default seam finds the repo record for taraneh-ct2-int8."""
    from transcribe.ct2model import recorded_sha256
    from transcribe.engines.taraneh_ct2_int8 import ENGINE_ID

    models_json = find_models_json(Path(__file__).resolve().parent)
    assert models_json is not None
    digest = recorded_sha256(models_json, ENGINE_ID)
    assert digest is not None
    assert len(digest) == 64
