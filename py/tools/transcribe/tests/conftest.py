from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from transcribe.audio import Samples
from transcribe.segmenter import Span
from transcribe.transcript import Word

RATE = 16_000


class FakeLoader:
    sample_rate = RATE

    def __init__(self, seconds: float) -> None:
        self.seconds = seconds

    def load(self, path: Path) -> Samples:
        return np.zeros(int(self.seconds * RATE), dtype=np.float32)


class FakeDetector:
    def __init__(self, spans: list[Span]) -> None:
        self.spans = spans

    def detect(self, samples: Samples) -> list[Span]:
        return self.spans


class FakeEngine:
    name = "fake"
    model = "fake-model"

    def __init__(self, words: list[tuple[Word, ...]]) -> None:
        self.words = words
        self.clip_lengths: list[float] = []

    def transcribe(self, clips: list[Samples]) -> list[tuple[Word, ...]]:
        self.clip_lengths = [len(c) / RATE for c in clips]
        return self.words[: len(clips)]


@pytest.fixture
def glossary_file(tmp_path: Path) -> Path:
    path = tmp_path / "glossary.yaml"
    path.write_text(
        "terms:\n"
        "  - term: PowerShell\n"
        '    spoken: ["پاورشل", "پاور شل"]\n'
        "  - term: WSL\n"
        '    spoken: ["دبلیو اس ال"]\n',
        "utf-8",
    )
    return path
