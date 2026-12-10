"""Tests for Persian-safe normalization and the Ghost Editor take scoring helpers."""

from __future__ import annotations

import pytest
from takepick.ghost import (
    SilenceBounds,
    comparison_tokens,
    normalize_text,
    repeated_prefix_length,
    score_take,
    silence_bounds,
    silence_score,
    tokens,
    word_overlap_coverage,
)

ZWNJ = "\u200c"


def test_normalization_keeps_persian_letters_and_zwnj() -> None:
    """Persian letters and ZWNJ survive normalization unchanged."""
    source = f"می{ZWNJ}روم به خانه"
    assert normalize_text(source) == f"می{ZWNJ}روم به خانه"


def test_normalization_maps_arabic_yeh_and_kaf_to_persian() -> None:
    """Arabic yeh and kaf become the Persian letters used in the script."""
    assert normalize_text("يك كتاب") == "یک کتاب"


def test_normalization_maps_both_digit_sets_to_ascii() -> None:
    """Persian and Arabic-Indic digits both become ASCII digits for comparison."""
    assert normalize_text("۲۰۲۶ و ٢٠٢٦") == "2026 و 2026"


def test_normalization_drops_diacritics_tatweel_and_punctuation() -> None:
    """Vowel marks, tatweel and punctuation go, while the base letters stay."""
    assert normalize_text("مُحَمَّدٌ، كتابـــة!") == "محمد کتابة"


def test_normalization_lowercases_latin_and_keeps_mixed_text() -> None:
    """Latin text lowercases while a mixed Persian and Latin line keeps both scripts."""
    assert normalize_text("سلام SQLite World!") == "سلام sqlite world"


def test_empty_text_normalizes_to_empty() -> None:
    """An empty or punctuation-only input gives empty text and no tokens."""
    assert normalize_text("") == ""
    assert normalize_text("...!!!") == ""
    assert tokens("") == ()

def test_comparison_tokens_ignore_zwnj_inside_words() -> None:
    """The comparison form matches a word written with and without ZWNJ."""
    assert comparison_tokens(f"می{ZWNJ}روم") == ("میروم",)


def test_coverage_counts_each_target_word_once_by_default() -> None:
    """A candidate that says every target word scores full coverage."""
    assert word_overlap_coverage("سلام SQLite", "خب سلام sqlite") == 1.0


def test_coverage_is_a_multiset_intersection() -> None:
    """A repeated target word needs the candidate to say it twice."""
    assert word_overlap_coverage("سلام سلام", "سلام") == 0.5


def test_coverage_matches_zwnj_spellings() -> None:
    """A target word with ZWNJ matches the same word typed without it."""
    assert word_overlap_coverage(f"می{ZWNJ}روم", "میروم") == 1.0


def test_coverage_with_empty_target_is_zero() -> None:
    """There is nothing to compare against when the target is empty."""
    assert word_overlap_coverage("", "سلام") == 0.0
    assert word_overlap_coverage("سلام", "") == 0.0


@pytest.mark.parametrize(
    ("take_tokens", "expected"),
    [
        (("سلام", "سلام", "sqlite"), 1),
        (("من", "فکر", "من", "فکر", "می‌کنم"), 2),
        (("خب", "سلام", "sqlite"), 0),
        (("می", "می‌روم", "خانه"), 1),
        (("و", "و", "سلام"), 1),
        ((), 0),
    ],
)
def test_repeated_prefix_detection(
    take_tokens: tuple[str, ...], expected: int
) -> None:
    """Immediate repeated runs and completed fragments count as false starts."""
    assert repeated_prefix_length(take_tokens) == expected


def test_silence_bounds_measure_lead_tail_and_clipping() -> None:
    """The bounds report the silence on each side and any word cut by an edge."""
    bounds = silence_bounds(10.0, 14.0, ((9.8, 10.2), (12.0, 13.1)))
    assert bounds.lead == 0.0
    assert bounds.tail == pytest.approx(0.9)
    assert bounds.clipped_words == 1


def test_silence_bounds_without_words_treat_the_range_as_dead_lead() -> None:
    """A range with no spoken words is one long dead lead."""
    assert silence_bounds(3.0, 5.5, ()) == SilenceBounds(
        lead=2.5, tail=0.0, clipped_words=0
    )


@pytest.mark.parametrize(
    ("bounds", "expected"),
    [
        (SilenceBounds(lead=0.1, tail=0.2, clipped_words=0), 1.0),
        (SilenceBounds(lead=0.0, tail=0.0, clipped_words=1), 0.0),
        (SilenceBounds(lead=1.5, tail=0.1, clipped_words=0), 0.5),
    ],
)
def test_silence_score_edges(bounds: SilenceBounds, expected: float) -> None:
    """Clipping scores zero, clean edges score one and long silence loses half."""
    assert silence_score(bounds) == pytest.approx(expected)


def test_score_take_rewards_a_clean_full_line() -> None:
    """A take that says the whole line with tight edges scores higher than a false start."""
    clean = score_take(
        "سلام SQLite",
        "سلام sqlite",
        ((10.1, 10.5), (10.6, 11.0)),
        10.0,
        11.1,
    )
    false_start = score_take(
        "سلام SQLite",
        "سلام سلام sqlite",
        ((10.1, 10.5), (10.5, 10.8), (10.9, 11.0)),
        10.0,
        11.1,
    )
    assert clean.coverage == 1.0
    assert clean.silence_score == 1.0
    assert clean.repeated_prefix_words == 0
    assert clean.score == 1.0
    assert false_start.repeated_prefix_words == 1
    assert false_start.score < clean.score
    assert any("repeats" in reason for reason in false_start.reasons)


def test_score_take_reports_a_missed_line_and_clipped_edges() -> None:
    """A take that says one of three words and cuts a word is scored down with reasons."""
    result = score_take(
        "یک دو سه",
        "یک",
        ((9.8, 10.2),),
        10.0,
        11.0,
    )
    assert result.coverage == pytest.approx(1 / 3, abs=1e-3)
    assert result.silence_score == 0.0
    assert any("says" in reason for reason in result.reasons)
    assert any("cuts" in reason for reason in result.reasons)
    assert result.score < 0.4
