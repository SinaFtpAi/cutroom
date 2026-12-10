"""A stand-in for the wav2vec2 model: places words at fixed slots and records every call."""

from __future__ import annotations

from typing import TYPE_CHECKING

from align.contracts import WordTiming

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from pathlib import Path

SLOT_SECONDS = 0.1
FAKE_SCORE = 0.9

# A small Persian alphabet in the shape wav2vec2 dictionaries use: "[pad]" first, "|" as delimiter.
DICTIONARY: dict[str, int] = {
    "[pad]": 0,
    "|": 1,
    **{char: index + 2 for index, char in enumerate("ابپتسلامکیهن")},
}


class FakeBackend:
    """Places each word in its own slot from the window start. Words in `unplaced` get None.

    `score` is the confidence of every placed word. A low value imitates a segment whose text
    the audio does not hold.
    """

    def __init__(
        self,
        unplaced: frozenset[str] = frozenset(),
        audio_seconds: float = 10.0,
        score: float = FAKE_SCORE,
    ) -> None:
        """Sets which words the model refuses to place, how long the audio is and the score."""
        self._unplaced = unplaced
        self._audio_seconds = audio_seconds
        self._score = score
        self.loaded: list[Path] = []
        self.calls: list[tuple[tuple[str, ...], float, float]] = []

    def dictionary(self) -> Mapping[str, int]:
        """The fake token dictionary."""
        return DICTIONARY

    def load_audio(self, path: Path) -> float:
        """Records the path and reports the configured length."""
        self.loaded.append(path)
        return self._audio_seconds

    def align_words(
        self, words: Sequence[str], start: float, end: float
    ) -> list[WordTiming | None]:
        """Records the call and returns one slot per word, None for the unplaced ones."""
        self.calls.append((tuple(words), start, end))
        timings: list[WordTiming | None] = []
        for index, word in enumerate(words):
            if word in self._unplaced:
                timings.append(None)
                continue
            slot_start = start + index * SLOT_SECONDS
            timings.append(WordTiming(slot_start, slot_start + SLOT_SECONDS, self._score))
        return timings
