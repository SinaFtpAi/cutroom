"""The characters the alignment model can place, and the cleaning that fits words to them."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Mapping

# wav2vec2 dictionaries use "|" as their word delimiter, so it is not a letter the model can place.
_NON_LETTER_TOKENS = frozenset({" ", "|"})


class Vocabulary:
    """Single characters of the model's dictionary, with the cleaning rules around them."""

    def __init__(
        self,
        dictionary: Mapping[str, int],
        ignored: frozenset[str],
        stripped: frozenset[str],
    ) -> None:
        """Keeps the single-character tokens of `dictionary` and the characters to drop."""
        self._characters = frozenset(
            token.lower()
            for token in dictionary
            if len(token) == 1 and token not in _NON_LETTER_TOKENS
        )
        self._ignored = ignored
        self._stripped = stripped

    def cleaned(self, word: str) -> str:
        """Removes the ignored and the stripped characters. Case and everything else is kept."""
        return "".join(
            char for char in word if char not in self._ignored and char not in self._stripped
        )

    def is_covered(self, text: str) -> bool:
        """True when every character of `text` is one the model can place."""
        return all(char.lower() in self._characters for char in text)

    def covered_part(self, text: str) -> str:
        """Only the characters of `text` that the model can place, in order."""
        return "".join(char for char in text if char.lower() in self._characters)
