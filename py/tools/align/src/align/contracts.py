"""What the aligner needs from a model backend. Tests swap in a fake with this shape."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from pathlib import Path


@dataclass(frozen=True)
class WordTiming:
    """Where the model placed one word, in seconds of the audio, with its confidence."""

    start: float
    end: float
    score: float | None


class AlignmentBackend(Protocol):
    """A loaded alignment model that works on one audio file at a time."""

    def dictionary(self) -> Mapping[str, int]:
        """The model's token dictionary (lowercase keys)."""
        ...

    def load_audio(self, path: Path) -> float:
        """Loads the audio the next `align_words` calls read from. Returns its length in seconds."""
        ...

    def align_words(
        self, words: Sequence[str], start: float, end: float
    ) -> list[WordTiming | None]:
        """Places `words`, in order, inside the audio window `start` to `end`.

        Returns one entry per word. None means the model could not place that word.
        """
        ...
