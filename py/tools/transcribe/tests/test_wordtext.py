from transcribe.transcript import Word
from transcribe.wordtext import WordTextRestorer


def test_replaces_broken_text_and_keeps_timing() -> None:
    words = (Word("پرو��ه", 1.0, 1.4), Word("خوبه", 1.4, 1.8))
    restored = WordTextRestorer().restore(["پروژه", "خوبه"], words)
    assert restored == (Word("پروژه", 1.0, 1.4), Word("خوبه", 1.4, 1.8))


def test_leaves_intact_words_alone() -> None:
    words = (Word("WSL", 0.0, 0.5),)
    assert WordTextRestorer().restore(["دبلیو"], words) == words


def test_returns_words_unchanged_when_counts_differ() -> None:
    words = (Word("��مادست", 0.0, 0.5),)
    assert WordTextRestorer().restore(["آماده", "ست"], words) == words
