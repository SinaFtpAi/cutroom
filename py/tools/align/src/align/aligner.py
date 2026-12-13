"""Replaces each word's times with forced-alignment times, and flags words not placed."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from align.support import SegmentSupport

if TYPE_CHECKING:
    from align.config import AlignmentSettings
    from align.contracts import AlignmentBackend, WordTiming
    from align.transcript import SegmentEntry, TranscriptFile, WordEntry
    from align.vocabulary import Vocabulary

TIME_DECIMALS = 3


@dataclass
class AlignmentCounts:
    """How the words of one transcript came out."""

    words: int = 0
    aligned: int = 0
    out_of_vocab: int = 0
    unsupported: int = 0

    @property
    def not_placed(self) -> int:
        """Words that were neither aligned, skipped for vocabulary reasons nor unsupported."""
        return self.words - self.aligned - self.out_of_vocab - self.unsupported


@dataclass(frozen=True)
class AlignmentResult:
    """The aligned transcript and the counts behind it.

    Attributes:
        transcript: The aligned transcript, words rebuilt from its segments.
        counts: How the words came out (aligned, out of vocabulary, and so on).
        unsupported_segments: One flag per transcript segment, in order, true
            when the audio did not support that segment's text (its placed
            words scored below the minimum, so every word kept its old times).
    """

    transcript: TranscriptFile
    counts: AlignmentCounts = field(default_factory=AlignmentCounts)
    unsupported_segments: tuple[bool, ...] = ()


class TranscriptAligner:
    """Aligns every segment of a transcript against the audio it was made from."""

    def __init__(
        self,
        settings: AlignmentSettings,
        vocabulary: Vocabulary,
        backend: AlignmentBackend,
    ) -> None:
        """Keeps the rules, the character set and the model that do the work."""
        self._settings = settings
        self._vocabulary = vocabulary
        self._backend = backend
        self._support = SegmentSupport(settings.min_segment_score)

    def align(self, transcript: TranscriptFile, audio_seconds: float) -> AlignmentResult:
        """Returns `transcript` with aligned word times. Words that were not placed keep theirs."""
        counts = AlignmentCounts()
        aligned = [
            self._align_segment(segment, audio_seconds, counts) for segment in transcript.segments
        ]
        return AlignmentResult(
            transcript.with_segments([entry for entry, _flag in aligned]),
            counts,
            tuple(flag for _entry, flag in aligned),
        )

    def _align_segment(
        self,
        segment: SegmentEntry,
        audio_seconds: float,
        counts: AlignmentCounts,
    ) -> tuple[SegmentEntry, bool]:
        """Aligns the sendable words of one segment in one model call. The rest are flagged.

        A segment the audio does not support (its placed words score below the minimum) keeps
        every word's old times. Forced alignment would otherwise pack its words at the window
        edge and write those times as if they were speech.
        """
        counts.words += len(segment.words)
        words: list[WordEntry] = [
            word.model_copy(update={"score": None, "aligned": False}) for word in segment.words
        ]
        planned: list[tuple[int, str]] = []
        for index, word in enumerate(segment.words):
            text = self._model_text(word.text, counts)
            if text:
                planned.append((index, text))
        if not planned:
            return segment.model_copy(update={"words": words}), False

        start, end = self._window(segment, audio_seconds)
        if end <= start:
            # The segment sits at or past the end of the audio, so its
            # clamped window is empty. Send nothing to the backend (its
            # window decode rejects an empty span): every word keeps its
            # old times and the support check below flags the segment
            # unsupported, exactly like audio that does not hold the text.
            timings: list[WordTiming | None] = [None] * len(planned)
        else:
            timings = self._backend.align_words([text for _, text in planned], start, end)
        placed = [
            (index, timing)
            for (index, _), timing in zip(planned, timings, strict=True)
            if timing is not None
        ]
        if not self._support.is_supported([timing for _, timing in placed]):
            counts.unsupported += len(placed)
            return segment.model_copy(update={"words": words}), True
        for index, timing in placed:
            words[index] = words[index].model_copy(update=self._placed_fields(timing))
            counts.aligned += 1
        return segment.model_copy(update={"words": words}), False

    @staticmethod
    def _placed_fields(timing: WordTiming) -> dict[str, float | bool | None]:
        """The word fields that a placed word takes from the model."""
        return {
            "start": round(timing.start, TIME_DECIMALS),
            "end": round(timing.end, TIME_DECIMALS),
            "score": timing.score,
            "aligned": True,
        }

    def _model_text(self, word_text: str, counts: AlignmentCounts) -> str:
        """The text sent to the model for one word. Empty when the word is not sent.

        With the vocabulary fallback on, a word holding a character the model cannot place is
        not sent at all, and is counted as out of vocabulary. With it off, those characters are
        dropped and the rest of the word is sent.
        """
        cleaned = self._vocabulary.cleaned(word_text)
        if not self._settings.vocab_fallback:
            return self._vocabulary.covered_part(cleaned)
        if cleaned and not self._vocabulary.is_covered(cleaned):
            counts.out_of_vocab += 1
            return ""
        return cleaned

    def _window(self, segment: SegmentEntry, audio_seconds: float) -> tuple[float, float]:
        """The audio span cut for a segment: its times plus padding, clamped to the file."""
        padding = self._settings.window_padding_seconds
        start = max(0.0, segment.start - padding)
        end = min(audio_seconds, segment.end + padding)
        return start, end
