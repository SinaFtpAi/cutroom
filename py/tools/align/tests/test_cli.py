from __future__ import annotations

import json
from typing import TYPE_CHECKING

from align.cli import Cli
from align.config import DEFAULT_CONFIG
from align.transcript import TranscriptStore
from fakes import FakeBackend

if TYPE_CHECKING:
    from pathlib import Path

    import pytest


def write_transcript(path: Path, words: list[tuple[str, float, float]]) -> Path:
    flat = [{"text": text, "start": start, "end": end} for text, start, end in words]
    data = {
        "source": "take.wav",
        "engine": "taraneh",
        "model": "test",
        "duration": 5.0,
        "segments": [
            {"start": 0.5, "end": 4.0, "text": " ".join(w[0] for w in words), "words": flat}
        ],
        "words": flat,
    }
    path.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    return path


def test_run_writes_the_aligned_transcript_next_to_the_input(tmp_path: Path) -> None:
    transcript = write_transcript(
        tmp_path / "take.json", [("سلام", 1.0, 1.0), ("PowerShell", 1.5, 2.0)]
    )
    backend = FakeBackend()

    code = Cli(backend_factory=lambda _settings: backend).main(
        ["--config", str(DEFAULT_CONFIG), "run", str(tmp_path / "take.wav"), str(transcript)]
    )

    assert code == 0
    assert backend.loaded == [tmp_path / "take.wav"]
    result = TranscriptStore().read(tmp_path / "take-aligned.json")
    assert result.words[0].aligned is True
    assert result.words[0].start == 0.0
    assert result.words[1].aligned is False
    assert result.words[1].start == 1.5


def test_run_reports_a_segment_the_audio_does_not_support(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    transcript = write_transcript(tmp_path / "take.json", [("سلام", 1.0, 1.2), ("ایمان", 1.3, 1.5)])
    output = tmp_path / "aligned.json"

    code = Cli(backend_factory=lambda _settings: FakeBackend(score=0.05)).main(
        ["--config", str(DEFAULT_CONFIG), "run", "take.wav", str(transcript), "-o", str(output)]
    )

    result = TranscriptStore().read(output)
    assert code == 0
    assert all(word.aligned is False for word in result.words)
    assert "2 words: 0 aligned, 0 out of vocabulary, 2 unsupported by the audio" in (
        capsys.readouterr().out
    )


def test_run_honours_the_output_flag(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    transcript = write_transcript(tmp_path / "take.json", [("سلام", 1.0, 1.2)])
    output = tmp_path / "out" / "aligned.json"

    code = Cli(backend_factory=lambda _settings: FakeBackend()).main(
        [
            "--config",
            str(DEFAULT_CONFIG),
            "run",
            "take.wav",
            str(transcript),
            "-o",
            str(output),
        ]
    )

    assert code == 0
    assert output.exists()
    assert "1 words: 1 aligned" in capsys.readouterr().out


def test_stats_prints_the_summary_of_both_files_and_the_start_change(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = write_transcript(tmp_path / "before.json", [("سلام", 1.0, 1.0), ("ایمان", 2.0, 2.2)])
    after = write_transcript(tmp_path / "after.json", [("سلام", 1.1, 1.3), ("ایمان", 2.0, 2.2)])

    code = Cli().main(["stats", str(before), str(after)])

    out = capsys.readouterr().out
    assert code == 0
    assert "2 words, 1 zero-length" in out
    assert "mean absolute start-time change: 50.0 ms" in out


def test_a_mismatch_between_files_is_reported_with_exit_code_one(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = write_transcript(tmp_path / "before.json", [("سلام", 1.0, 1.0)])
    after = write_transcript(tmp_path / "after.json", [("ایمان", 1.0, 1.0)])

    code = Cli().main(["stats", str(before), str(after)])

    assert code == 1
    assert "align: word text differs" in capsys.readouterr().err
