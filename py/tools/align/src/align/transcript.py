"""The transcript JSON that `transcribe` writes, and that `align` reads and writes back."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Self

from pydantic import BaseModel, ConfigDict, model_validator

if TYPE_CHECKING:
    from pathlib import Path


class WordEntry(BaseModel):
    """One word with its times in seconds. `score` and `aligned` are written by `align`."""

    model_config = ConfigDict(extra="forbid")

    text: str
    start: float
    end: float
    score: float | None = None
    aligned: bool | None = None


class SegmentEntry(BaseModel):
    """A stretch of speech with its words."""

    model_config = ConfigDict(extra="forbid")

    start: float
    end: float
    text: str
    words: list[WordEntry]


class TranscriptFile(BaseModel):
    """A whole file's transcript: metadata, segments with their words, and a flat word list."""

    model_config = ConfigDict(extra="forbid")

    source: str
    engine: str
    model: str
    duration: float
    segments: list[SegmentEntry]
    words: list[WordEntry]

    @model_validator(mode="after")
    def _flat_words_match_segments(self) -> Self:
        """Rejects a file whose flat word list disagrees with the words inside its segments."""
        nested = [word for segment in self.segments for word in segment.words]
        if nested != self.words:
            message = "the flat word list does not match the words inside the segments"
            raise ValueError(message)
        return self

    def with_segments(self, segments: list[SegmentEntry]) -> TranscriptFile:
        """Returns a copy with new segments and the flat word list rebuilt from them."""
        words = [word for segment in segments for word in segment.words]
        return self.model_copy(update={"segments": segments, "words": words})


class TranscriptStore:
    """Reads and writes transcript JSON."""

    def read(self, path: Path) -> TranscriptFile:
        """Loads and validates a transcript file."""
        return TranscriptFile.model_validate_json(path.read_text("utf-8"))

    def write(self, transcript: TranscriptFile, path: Path) -> None:
        """Writes UTF-8 JSON, keeping Persian text readable (no escaped code points)."""
        path.parent.mkdir(parents=True, exist_ok=True)
        text = json.dumps(transcript.model_dump(mode="json"), ensure_ascii=False, indent=2)
        path.write_text(text + "\n", "utf-8")
