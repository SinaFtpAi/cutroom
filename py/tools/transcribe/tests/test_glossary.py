from pathlib import Path

from transcribe.glossary import Glossary
from transcribe.transcript import Word


def test_replaces_a_single_word_and_keeps_its_timing(glossary_file: Path) -> None:
    glossary = Glossary.from_yaml(glossary_file)
    words = (Word("باز", 0.0, 0.3), Word("پاورشل", 0.3, 0.9))
    assert glossary.apply(words) == (Word("باز", 0.0, 0.3), Word("PowerShell", 0.3, 0.9))


def test_merges_a_multi_word_spelling_into_one_word(glossary_file: Path) -> None:
    glossary = Glossary.from_yaml(glossary_file)
    words = (
        Word("دبلیو", 1.0, 1.2),
        Word("اس", 1.2, 1.4),
        Word("ال", 1.4, 1.6),
        Word("ه", 1.6, 1.7),
    )
    assert glossary.apply(words) == (Word("WSL", 1.0, 1.6), Word("ه", 1.6, 1.7))


def test_matches_across_half_spaces_letter_variants_and_punctuation(glossary_file: Path) -> None:
    glossary = Glossary.from_yaml(glossary_file)
    assert glossary.apply((Word("پاور‌شل،", 0, 1),)) == (Word("PowerShell", 0, 1),)


def test_leaves_unknown_words_alone(glossary_file: Path) -> None:
    glossary = Glossary.from_yaml(glossary_file)
    words = (Word("سلام", 0, 1), Word("پاور", 1, 2))
    assert glossary.apply(words) == words


def test_normalize_folds_arabic_letters_and_diacritics() -> None:
    assert Glossary.normalize("كيبورد") == "کیبورد"
    assert Glossary.normalize("پاورشِل") == "پاورشل"
