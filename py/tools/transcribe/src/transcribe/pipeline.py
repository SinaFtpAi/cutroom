"""The transcription pipeline: audio, speech spans, segments, engine, glossary."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

from transcribe.transcript import Segment, Transcript

if TYPE_CHECKING:
    from pathlib import Path

    from transcribe.audio import Samples
    from transcribe.engines.base import Engine
    from transcribe.glossary import Glossary
    from transcribe.segmenter import SegmentPlanner, Span


class Loader(Protocol):
    """Reads a media file as mono samples."""

    sample_rate: int

    def load(self, path: Path) -> Samples:
        """Returns the file's samples."""
        ...


class Detector(Protocol):
    """Finds speech in samples."""

    def detect(self, samples: Samples) -> list[Span]:
        """Returns the speech spans in seconds."""
        ...


class Transcriber:
    """Runs one file through every step and returns its transcript."""

    def __init__(
        self,
        loader: Loader,
        detector: Detector,
        planner: SegmentPlanner,
        engine: Engine,
        glossary: Glossary,
    ) -> None:
        """Takes the collaborators for each step."""
        self._loader = loader
        self._detector = detector
        self._planner = planner
        self._engine = engine
        self._glossary = glossary

    def run(self, path: Path) -> Transcript:
        """Transcribes `path`; word times are seconds from the start of the file."""
        samples = self._loader.load(path)
        rate = self._loader.sample_rate
        segments = self._planner.plan(self._detector.detect(samples))
        clips = [samples[int(s.start * rate) : int(s.end * rate)] for s in segments]
        decoded = self._engine.transcribe(clips) if clips else []
        return Transcript(
            source=path.name,
            engine=self._engine.name,
            model=self._engine.model,
            duration=len(samples) / rate,
            segments=tuple(
                Segment(
                    start=span.start,
                    end=span.end,
                    words=self._glossary.apply(tuple(w.shifted(span.start) for w in words)),
                )
                for span, words in zip(segments, decoded, strict=True)
                if words
            ),
        )
