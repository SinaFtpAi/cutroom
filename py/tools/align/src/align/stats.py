"""Word-time statistics: how many words are zero length, and how far starts moved between files."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from align.transcript import TranscriptFile


@dataclass(frozen=True)
class WordSummary:
    """Counts and the mean length of the words in one transcript."""

    words: int
    zero_length: int
    mean_length_seconds: float


class TranscriptStats:
    """Computes the word-time statistics that `align stats` prints."""

    def summarize(self, transcript: TranscriptFile) -> WordSummary:
        """Counts the words, the zero-length words (end not after start) and their mean length."""
        lengths = [word.end - word.start for word in transcript.words]
        if not lengths:
            return WordSummary(words=0, zero_length=0, mean_length_seconds=0.0)
        zero_length = sum(1 for word in transcript.words if word.end <= word.start)
        return WordSummary(
            words=len(lengths),
            zero_length=zero_length,
            mean_length_seconds=sum(lengths) / len(lengths),
        )

    def mean_start_change(self, before: TranscriptFile, after: TranscriptFile) -> float:
        """Mean absolute change of word start times, in seconds, word by word.

        Both files must hold the same words in the same order, or the pairing is meaningless.
        """
        if len(before.words) != len(after.words):
            message = (
                f"the files hold different word counts ({len(before.words)} and {len(after.words)})"
            )
            raise ValueError(message)
        if not before.words:
            return 0.0
        changes: list[float] = []
        for old, new in zip(before.words, after.words, strict=True):
            if old.text != new.text:
                message = f"word text differs: {old.text!r} and {new.text!r}"
                raise ValueError(message)
            changes.append(abs(new.start - old.start))
        return sum(changes) / len(changes)
