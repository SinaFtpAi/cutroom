from __future__ import annotations

import pytest

from align.stats import TranscriptStats
from align.transcript import TranscriptFile


def make_transcript(words: list[tuple[str, float, float]]) -> TranscriptFile:
    flat = [{"text": text, "start": start, "end": end} for text, start, end in words]
    return TranscriptFile.model_validate(
        {
            "source": "take.wav",
            "engine": "taraneh",
            "model": "test",
            "duration": 5.0,
            "segments": [{"start": 0.0, "end": 5.0, "text": "", "words": flat}],
            "words": flat,
        }
    )


def test_summary_counts_zero_length_words_and_their_mean_length() -> None:
    transcript = make_transcript([("a", 1.0, 1.0), ("b", 2.0, 2.2), ("c", 3.0, 3.4)])

    summary = TranscriptStats().summarize(transcript)

    assert summary.words == 3
    assert summary.zero_length == 1
    assert summary.mean_length_seconds == pytest.approx((0.0 + 0.2 + 0.4) / 3)


def test_summary_of_an_empty_transcript_is_all_zero() -> None:
    summary = TranscriptStats().summarize(make_transcript([]))

    assert (summary.words, summary.zero_length, summary.mean_length_seconds) == (0, 0, 0.0)


def test_mean_start_change_is_the_mean_of_absolute_differences() -> None:
    before = make_transcript([("a", 1.0, 1.2), ("b", 2.0, 2.2)])
    after = make_transcript([("a", 1.1, 1.3), ("b", 1.8, 2.0)])

    assert TranscriptStats().mean_start_change(before, after) == pytest.approx(0.15)


def test_mean_start_change_rejects_files_with_different_word_counts() -> None:
    before = make_transcript([("a", 1.0, 1.2)])
    after = make_transcript([("a", 1.0, 1.2), ("b", 2.0, 2.2)])

    with pytest.raises(ValueError, match="different word counts"):
        TranscriptStats().mean_start_change(before, after)


def test_mean_start_change_rejects_different_word_text() -> None:
    before = make_transcript([("a", 1.0, 1.2)])
    after = make_transcript([("z", 1.0, 1.2)])

    with pytest.raises(ValueError, match="word text differs"):
        TranscriptStats().mean_start_change(before, after)
