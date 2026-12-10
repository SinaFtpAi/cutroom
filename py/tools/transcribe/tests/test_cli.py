from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from conftest import FakeDetector, FakeEngine
from transcribe import cli
from transcribe.config import DEFAULT_CONFIG, SettingsLoader
from transcribe.engines.gemini import GeminiTranscriber
from transcribe.segmenter import Span
from transcribe.transcript import Transcript, Word


class FakeSilero(FakeDetector):
    def __init__(self, *_args: Any) -> None:
        super().__init__([Span(0, 1)])


@pytest.fixture
def app(monkeypatch: pytest.MonkeyPatch) -> cli.App:
    import transcribe.vad

    monkeypatch.setattr(transcribe.vad, "SileroDetector", FakeSilero)
    monkeypatch.setattr(cli, "AudioLoader", lambda: _Loader())
    monkeypatch.setattr(
        cli.EngineFactory, "build", lambda self, name: FakeEngine([(Word(name, 0.1, 0.4),)])
    )
    return cli.App(SettingsLoader(DEFAULT_CONFIG).load())


class _Loader:
    sample_rate = 16_000

    def load(self, path: Path) -> Any:
        import numpy as np

        return np.zeros(16_000 * 2, dtype=np.float32)


def test_run_writes_the_transcript(app: cli.App, tmp_path: Path) -> None:
    transcript = app.run(Path("take.mov"), tmp_path / "take.json", "taraneh")
    assert (tmp_path / "take.json").exists()
    assert transcript.words == (Word("taraneh", 0.1, 0.4),)


def test_bakeoff_runs_every_engine_and_writes_a_report(app: cli.App, tmp_path: Path) -> None:
    report = app.bakeoff(Path("take.mov"), tmp_path)
    text = report.read_text("utf-8")
    assert "== taraneh" in text
    assert "== whisper" in text
    assert (tmp_path / "take.taraneh.json").exists()
    assert (tmp_path / "take.whisper.json").exists()


def test_cli_run_defaults_the_output_next_to_the_source(
    app: cli.App,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    source = tmp_path / "take.mov"
    assert cli.Cli(lambda settings: app).main(["run", str(source)]) == 0
    assert (tmp_path / "take.json").exists()
    assert "1 words" in capsys.readouterr().out


def test_cli_bakeoff(
    app: cli.App,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert (
        cli.Cli(lambda settings: app).main(
            ["bakeoff", str(tmp_path / "take.mov"), "-o", str(tmp_path)]
        )
        == 0
    )
    assert "Report" in capsys.readouterr().out


def test_cli_model_flag_overrides_the_gemini_model(
    app: cli.App,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen_models: list[str] = []

    def fake_transcribe(engine: GeminiTranscriber, path: Path) -> Transcript:
        seen_models.append(engine.model)
        return Transcript(
            source=path.name,
            engine=engine.name,
            model=engine.model,
            duration=2.0,
            segments=(),
        )

    monkeypatch.setattr(GeminiTranscriber, "transcribe", fake_transcribe)
    source = tmp_path / "take.mov"
    output = tmp_path / "take.json"
    result = cli.Cli(lambda settings: app).main(
        [
            "run",
            str(source),
            "--engine",
            "gemini",
            "--model",
            "some/model:free",
            "-o",
            str(output),
        ]
    )
    assert result == 0
    assert seen_models == ["some/model:free"]
    assert '"model": "some/model:free"' in output.read_text("utf-8")


def test_cli_model_flag_is_rejected_for_a_local_engine(
    app: cli.App,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    source = tmp_path / "take.mov"
    with pytest.raises(SystemExit) as excinfo:
        cli.Cli(lambda settings: app).main(
            ["run", str(source), "--engine", "taraneh", "--model", "some/model:free"]
        )
    assert excinfo.value.code == 2
    assert "--model only works with --engine gemini" in capsys.readouterr().err


def test_unknown_engine_is_rejected() -> None:
    factory = cli.EngineFactory(SettingsLoader(DEFAULT_CONFIG).load())
    with pytest.raises(ValueError, match="Unknown engine"):
        factory.build("nope")
