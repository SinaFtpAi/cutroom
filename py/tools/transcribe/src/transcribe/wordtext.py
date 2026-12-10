"""Restores word text that the aligner breaks apart.

The Taraneh aligner decodes each character token on its own. A letter that the
tokenizer stores as two byte tokens (some Persian letters) then decodes to the
Unicode replacement character, which breaks the word. The decoder's own text
is correct, so the aligned words take their text from it and keep their timing.
"""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence

    from transcribe.transcript import Word

_BROKEN = "�"


class WordTextRestorer:
    """Puts the decoder's word text back onto aligned words."""

    def restore(self, reference: Sequence[str], words: Sequence[Word]) -> tuple[Word, ...]:
        """Returns `words` with their text taken from `reference`, word for word.

        Args:
            reference: The decoded text split into words, in the order the aligner saw them.
            words: The aligned words, whose text may contain broken characters.

        Returns:
            The words with restored text. When the two lists differ in length the
            pairing is unknown, so the words come back unchanged.
        """
        if len(reference) != len(words):
            return tuple(words)
        return tuple(
            replace(word, text=text) if _BROKEN in word.text else word
            for word, text in zip(words, reference, strict=True)
        )
