"""The transcript data model and its JSON form."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path


@dataclass(frozen=True)
class Word:
    """One spoken word with its time span in seconds."""

    text: str
    start: float
    end: float

    def shifted(self, offset: float) -> Word:
        """Returns the same word moved by `offset` seconds."""
        return Word(self.text, self.start + offset, self.end + offset)


@dataclass(frozen=True)
class Segment:
    """A stretch of speech decoded in one pass, with its words."""

    start: float
    end: float
    words: tuple[Word, ...]

    @property
    def text(self) -> str:
        """The segment's words joined with spaces."""
        return " ".join(word.text for word in self.words)


@dataclass(frozen=True)
class Transcript:
    """A whole file's transcript, as written to JSON."""

    source: str
    engine: str
    model: str
    duration: float
    segments: tuple[Segment, ...] = field(default_factory=tuple)

    @property
    def words(self) -> tuple[Word, ...]:
        """Every word of every segment, in order."""
        return tuple(word for segment in self.segments for word in segment.words)

    def to_dict(self) -> dict[str, Any]:
        """Builds the JSON shape: metadata, segments with text, and a flat word list."""
        return {
            "source": self.source,
            "engine": self.engine,
            "model": self.model,
            "duration": round(self.duration, 3),
            "segments": [
                {
                    "start": round(segment.start, 3),
                    "end": round(segment.end, 3),
                    "text": segment.text,
                    "words": [self._word(word) for word in segment.words],
                }
                for segment in self.segments
            ],
            "words": [self._word(word) for word in self.words],
        }

    def write_json(self, path: Path) -> None:
        """Writes the transcript as UTF-8 JSON, keeping Persian text readable."""
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_dict(), ensure_ascii=False, indent=2) + "\n", "utf-8")

    @staticmethod
    def _word(word: Word) -> dict[str, Any]:
        data = asdict(word)
        data["start"] = round(word.start, 3)
        data["end"] = round(word.end, 3)
        return data
