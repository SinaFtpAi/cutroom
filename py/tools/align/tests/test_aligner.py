from __future__ import annotations

from typing import TYPE_CHECKING

from align.aligner import TranscriptAligner
from align.config import AlignmentSettings
from align.contracts import WordTiming
from align.transcript import TranscriptFile
from align.vocabulary import Vocabulary
from fakes import DICTIONARY, FakeBackend

if TYPE_CHECKING:
    from collections.abc import Sequence

IGNORED = frozenset({"‌", "ـ"})
STRIPPED = frozenset("؟،.")
MIN_SEGMENT_SCORE = 0.3


def make_transcript(
    *segments: tuple[float, float, list[tuple[str, float, float]]],
) -> TranscriptFile:
    return TranscriptFile.model_validate(
        {
            "source": "take.wav",
            "engine": "taraneh",
            "model": "test",
            "duration": 10.0,
            "segments": [
                {
                    "start": start,
                    "end": end,
                    "text": " ".join(text for text, _, _ in words),
                    "words": [{"text": t, "start": s, "end": e} for t, s, e in words],
                }
                for start, end, words in segments
            ],
            "words": [
                {"text": t, "start": s, "end": e} for _, _, words in segments for t, s, e in words
            ],
        }
    )


def make_aligner(backend: FakeBackend, *, vocab_fallback: bool = True) -> TranscriptAligner:
    settings = AlignmentSettings(
        window_padding_seconds=0.5,
        min_segment_score=MIN_SEGMENT_SCORE,
        vocab_fallback=vocab_fallback,
        ignored_characters=tuple(sorted(IGNORED)),
        strip_characters="".join(sorted(STRIPPED)),
    )
    vocabulary = Vocabulary(DICTIONARY, IGNORED, STRIPPED)
    return TranscriptAligner(settings, vocabulary, backend)


def test_placed_words_take_the_model_times_and_are_flagged_aligned() -> None:
    backend = FakeBackend()
    transcript = make_transcript((1.0, 2.0, [("سلام", 0.0, 0.0), ("ایمان", 0.0, 0.0)]))

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    first, second = result.transcript.words
    assert (first.start, first.end, first.score, first.aligned) == (0.5, 0.6, 0.9, True)
    assert (second.start, second.end, second.score, second.aligned) == (0.6, 0.7, 0.9, True)
    assert result.counts.aligned == 2
    assert result.counts.not_placed == 0


def test_the_window_is_the_segment_padded_and_clamped_to_the_audio() -> None:
    backend = FakeBackend(audio_seconds=10.0)
    transcript = make_transcript((0.2, 9.8, [("سلام", 0.0, 0.0)]))

    make_aligner(backend).align(transcript, audio_seconds=10.0)

    assert backend.calls == [(("سلام",), 0.0, 10.0)]


def test_a_segment_past_the_end_of_the_audio_keeps_its_times_and_is_unsupported() -> None:
    # The segment's padded window clamps to `end <= start` (its start is
    # past the 10 s file). It must not reach the backend at all: the words
    # keep their old times, the segment is flagged unsupported, and the
    # earlier segment still aligns.
    backend = FakeBackend(audio_seconds=10.0)
    transcript = make_transcript(
        (1.0, 2.0, [("سلام", 1.0, 1.2)]),
        (20.0, 21.0, [("سلام", 20.0, 20.2), ("ایمان", 20.3, 20.5)]),
    )

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    past = result.transcript.segments[1].words
    assert [(word.start, word.end, word.aligned) for word in past] == [
        (20.0, 20.2, False),
        (20.3, 20.5, False),
    ]
    assert result.unsupported_segments == (False, True)
    assert backend.calls == [(("سلام",), 0.5, 2.5)]
    assert result.counts.aligned == 1


def test_a_word_with_an_unknown_character_keeps_its_times_and_is_not_sent() -> None:
    backend = FakeBackend()
    transcript = make_transcript((1.0, 2.0, [("سلام", 0.0, 0.0), ("PowerShell", 1.4, 1.9)]))

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    power = result.transcript.words[1]
    assert (power.start, power.end, power.score, power.aligned) == (1.4, 1.9, None, False)
    assert backend.calls == [(("سلام",), 0.5, 2.5)]
    assert result.counts.out_of_vocab == 1
    assert result.counts.aligned == 1
    assert result.counts.not_placed == 0


def test_a_word_the_model_cannot_place_keeps_its_old_times() -> None:
    backend = FakeBackend(unplaced=frozenset({"ایمان"}))
    transcript = make_transcript((1.0, 2.0, [("سلام", 0.0, 0.0), ("ایمان", 1.5, 1.6)]))

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    second = result.transcript.words[1]
    assert (second.start, second.end, second.aligned) == (1.5, 1.6, False)
    assert result.counts.not_placed == 1


def test_stripped_punctuation_is_not_sent_but_stays_in_the_text() -> None:
    backend = FakeBackend()
    transcript = make_transcript((1.0, 2.0, [("سلام؟", 0.0, 0.0)]))

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    assert backend.calls == [(("سلام",), 0.5, 2.5)]
    assert result.transcript.words[0].text == "سلام؟"
    assert result.transcript.words[0].aligned is True


def test_a_segment_with_nothing_sendable_makes_no_model_call() -> None:
    backend = FakeBackend()
    transcript = make_transcript((1.0, 2.0, [("PowerShell", 1.4, 1.9)]))

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    assert backend.calls == []
    assert result.transcript.words[0].aligned is False


def test_with_the_fallback_off_unknown_characters_are_dropped_and_the_rest_is_sent() -> None:
    backend = FakeBackend()
    transcript = make_transcript(
        (1.0, 2.0, [("PowerShell", 1.4, 1.9), ("سلامX", 1.9, 2.0)]),
    )

    result = make_aligner(backend, vocab_fallback=False).align(transcript, audio_seconds=10.0)

    assert backend.calls == [(("سلام",), 0.5, 2.5)]
    assert result.transcript.words[0].aligned is False
    assert result.transcript.words[1].aligned is True
    assert result.counts.out_of_vocab == 0
    assert result.counts.not_placed == 1


def test_a_segment_the_audio_does_not_hold_keeps_its_old_times() -> None:
    # The silent-segment case: the model packs the words at the window edge with near-zero
    # confidence. Those packed times must not replace the transcript's times.
    backend = FakeBackend(score=0.05)
    transcript = make_transcript(
        (1.0, 2.0, [("سلام", 1.4, 1.6), ("ایمان", 1.6, 1.9)]),
    )

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    first, second = result.transcript.words
    assert (first.start, first.end, first.score, first.aligned) == (1.4, 1.6, None, False)
    assert (second.start, second.end, second.score, second.aligned) == (1.6, 1.9, None, False)
    assert result.counts.aligned == 0
    assert result.counts.unsupported == 2
    assert result.counts.not_placed == 0


def test_a_segment_at_the_minimum_score_is_kept() -> None:
    backend = FakeBackend(score=MIN_SEGMENT_SCORE)
    transcript = make_transcript((1.0, 2.0, [("سلام", 0.0, 0.0)]))

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    assert result.transcript.words[0].aligned is True
    assert result.counts.unsupported == 0


class SilentBeforeWindowBackend(FakeBackend):
    """Gives every window that starts before `boundary` a near-zero score, like silent audio."""

    def __init__(self, boundary: float) -> None:
        """Remembers the window start from which the audio is speech again."""
        super().__init__()
        self._boundary = boundary

    def align_words(
        self, words: Sequence[str], start: float, end: float
    ) -> list[WordTiming | None]:
        """Lowers the score of the placed words when the window starts in the silent part."""
        timings = super().align_words(words, start, end)
        if start >= self._boundary:
            return timings
        return [
            None if timing is None else WordTiming(timing.start, timing.end, 0.05)
            for timing in timings
        ]


def test_an_unsupported_segment_does_not_stop_a_supported_one_from_aligning() -> None:
    transcript = make_transcript(
        (1.0, 2.0, [("سلام", 0.0, 0.0)]),
        (3.0, 4.0, [("ایمان", 3.2, 3.4)]),
    )
    backend = SilentBeforeWindowBackend(boundary=1.0)

    result = make_aligner(backend).align(transcript, audio_seconds=10.0)

    silent, speech = result.transcript.words
    assert (silent.start, silent.end, silent.aligned) == (0.0, 0.0, False)
    assert speech.aligned is True
    assert result.counts.unsupported == 1
    assert result.counts.aligned == 1
