from __future__ import annotations

from align.contracts import WordTiming
from align.support import SegmentSupport


def timing(score: float | None) -> WordTiming:
    return WordTiming(start=1.0, end=1.2, score=score)


def test_a_mean_at_the_minimum_is_supported() -> None:
    support = SegmentSupport(min_score=0.5)

    assert support.is_supported([timing(0.2), timing(0.8)]) is True


def test_a_mean_below_the_minimum_is_not_supported() -> None:
    support = SegmentSupport(min_score=0.5)

    assert support.is_supported([timing(0.1), timing(0.4)]) is False


def test_a_word_without_a_score_is_left_out_of_the_mean() -> None:
    support = SegmentSupport(min_score=0.5)

    assert support.is_supported([timing(None), timing(0.9)]) is True


def test_no_scores_at_all_is_not_supported() -> None:
    support = SegmentSupport(min_score=0.5)

    assert support.is_supported([timing(None)]) is False


def test_no_placed_words_is_not_supported() -> None:
    assert SegmentSupport(min_score=0.5).is_supported([]) is False
