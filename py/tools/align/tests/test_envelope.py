"""Tests for the voice-envelope late-word check (CR-W5101, task P2.08).

Synthetic samples at 1 kHz keep the arithmetic readable: 10 ms frames are
10 samples, a tone is a constant amplitude, silence is zeros.
"""

from __future__ import annotations

import pytest

from align.envelope import check_word_onsets
from align.transcript import WordEntry

RATE = 1000


def samples(spans: list[tuple[float, float]], amplitude: float = 0.5) -> list[float]:
    """Builds samples that are silent except inside the given (start, end) spans."""
    total = int(max(end for _start, end in spans) * RATE) if spans else 0
    values = [0.0] * total
    for start, end in spans:
        for index in range(int(start * RATE), int(end * RATE)):
            values[index] = amplitude
    return values


def word(text: str, start: float, end: float) -> WordEntry:
    """Builds one timed word."""
    return WordEntry(text=text, start=start, end=end)


def test_a_word_half_a_second_late_after_a_long_pause_is_flagged() -> None:
    # The 2026-11-27 lesson: 2 s of silence, voice from 2.0 s, word at 2.5 s.
    findings = check_word_onsets(
        [word("سلام", 2.5, 2.8)], samples([(2.0, 4.0)]), RATE
    )

    assert len(findings) == 1
    finding = findings[0]
    assert finding.code == "CR-W5101"
    assert finding.severity.value == "warning"
    assert finding.location is not None
    assert finding.location.seconds == pytest.approx(2.5)
    assert finding.data is not None
    assert finding.data["word_text"] == "سلام"
    assert finding.data["word_index"] == 0
    assert finding.data["onset_seconds"] == pytest.approx(2.0, abs=0.02)
    assert finding.data["late_by_seconds"] == pytest.approx(0.5, abs=0.02)
    assert finding.data["pause_seconds"] == pytest.approx(2.0, abs=0.02)


def test_an_on_time_word_after_a_long_pause_is_not_flagged() -> None:
    findings = check_word_onsets(
        [word("سلام", 2.05, 2.4)], samples([(2.0, 4.0)]), RATE
    )

    assert findings == []


def test_a_word_exactly_at_the_late_threshold_is_not_flagged() -> None:
    findings = check_word_onsets(
        [word("سلام", 2.3, 2.6)], samples([(2.0, 4.0)]), RATE
    )

    assert findings == []


def test_a_word_just_past_the_late_threshold_is_flagged() -> None:
    findings = check_word_onsets(
        [word("سلام", 2.35, 2.6)], samples([(2.0, 4.0)]), RATE
    )

    assert len(findings) == 1


def test_lateness_after_a_short_pause_is_not_flagged() -> None:
    # Speech, 0.5 s of silence (not a long pause), speech again; the word
    # after the short gap starts 0.5 s after the new onset.
    findings = check_word_onsets(
        [word("سلام", 2.0, 2.3)], samples([(0.0, 1.0), (1.5, 3.0)]), RATE
    )

    assert findings == []


def test_a_word_that_starts_before_the_onset_is_not_flagged() -> None:
    findings = check_word_onsets(
        [word("سلام", 1.9, 2.4)], samples([(2.0, 4.0)]), RATE
    )

    assert findings == []


def test_only_the_first_word_after_an_onset_is_checked() -> None:
    words = [word("سلام", 2.05, 2.3), word("ایمان", 2.45, 2.7)]
    findings = check_word_onsets(words, samples([(2.0, 4.0)]), RATE)

    assert findings == []


def test_two_long_pauses_with_late_words_produce_two_findings() -> None:
    words = [word("سلام", 2.5, 2.8), word("ایمان", 6.5, 6.8)]
    spans = [(2.0, 4.0), (6.0, 8.0)]
    # Silence 4.0-6.0 is the second long pause.
    findings = check_word_onsets(words, samples(spans), RATE)

    assert [finding.code for finding in findings] == ["CR-W5101", "CR-W5101"]
    assert findings[1].data is not None
    assert findings[1].data["word_index"] == 1


def test_audio_below_the_silence_threshold_has_no_onset() -> None:
    findings = check_word_onsets(
        [word("سلام", 2.5, 2.8)], samples([(2.0, 4.0)], amplitude=0.005), RATE
    )

    assert findings == []


def test_no_words_and_no_samples_produce_no_findings() -> None:
    assert check_word_onsets([], samples([(2.0, 4.0)]), RATE) == []
    assert check_word_onsets([word("سلام", 2.5, 2.8)], [], RATE) == []
