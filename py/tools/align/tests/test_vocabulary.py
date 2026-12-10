from __future__ import annotations

from align.vocabulary import Vocabulary
from fakes import DICTIONARY

ZWNJ = "‌"
TATWEEL = "ـ"


def make_vocabulary() -> Vocabulary:
    return Vocabulary(DICTIONARY, frozenset({ZWNJ, TATWEEL}), frozenset("؟،."))


def test_cleaned_removes_ignored_and_stripped_characters_and_keeps_the_rest() -> None:
    assert make_vocabulary().cleaned(f"می{ZWNJ}گه؟") == "میگه"
    assert make_vocabulary().cleaned(f"سلا{TATWEEL}م.") == "سلام"


def test_is_covered_is_true_only_for_characters_in_the_dictionary() -> None:
    vocabulary = make_vocabulary()
    assert vocabulary.is_covered("سلام") is True
    assert vocabulary.is_covered("PowerShell") is False
    assert vocabulary.is_covered("سلامX") is False


def test_separator_and_special_tokens_are_not_letters() -> None:
    vocabulary = make_vocabulary()
    assert vocabulary.is_covered("|") is False
    assert vocabulary.is_covered("[pad]") is False


def test_covered_part_keeps_only_the_placeable_characters_in_order() -> None:
    assert make_vocabulary().covered_part("سلامX۱") == "سلام"
    assert make_vocabulary().covered_part("PowerShell") == ""
