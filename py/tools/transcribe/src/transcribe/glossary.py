"""Puts English tech terms back into Latin script."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING

import yaml

from transcribe.transcript import Word

if TYPE_CHECKING:
    from pathlib import Path

# Arabic letter forms and marks that vary between writers but mean the same Persian word.
_LETTERS = str.maketrans(
    {
        "\u064a": "\u06cc",  # Arabic yeh -> Persian yeh
        "\u0649": "\u06cc",  # alef maksura -> Persian yeh
        "\u0643": "\u06a9",  # Arabic kaf -> Persian keheh
        "\u0629": "\u0647",  # teh marbuta -> heh
        "\u200c": "",  # zero width non joiner (half space)
        "\u200f": "",  # right to left mark
    }
)
_MARKS = re.compile(r"[ً-ٰٟ]")
_EDGE_PUNCTUATION = ".,!?:;«»،؛؟…\"'()"


@dataclass(frozen=True)
class Term:
    """A term and the Persian spellings a model may produce for it."""

    term: str
    spoken: tuple[tuple[str, ...], ...]


class Glossary:
    """Replaces Persian script spellings of tech terms with the Latin term.

    Matching is on whole words after normalization (letter variants, half spaces and
    diacritics removed), so «پاور‌شل» and «پاور شل» both become PowerShell. A spelling
    of several words is merged into one word spanning their combined time.
    """

    def __init__(self, terms: list[Term]) -> None:
        """Indexes the terms, longest spellings first so they win over shorter ones."""
        rules = [(spoken, term.term) for term in terms for spoken in term.spoken]
        self._rules = sorted(rules, key=lambda rule: len(rule[0]), reverse=True)

    @classmethod
    def from_yaml(cls, path: Path) -> Glossary:
        """Loads `terms: [{term, spoken: [...]}]` from a YAML file."""
        raw = yaml.safe_load(path.read_text("utf-8")) or {}
        terms = [
            Term(
                term=str(entry["term"]),
                spoken=tuple(tuple(cls.normalize(s).split()) for s in entry["spoken"]),
            )
            for entry in raw.get("terms", [])
        ]
        return cls(terms)

    @staticmethod
    def normalize(text: str) -> str:
        """Folds spelling variants so equal words compare equal."""
        text = _MARKS.sub("", text.translate(_LETTERS))
        return " ".join(part.strip(_EDGE_PUNCTUATION) for part in text.split())

    def apply(self, words: tuple[Word, ...]) -> tuple[Word, ...]:
        """Returns `words` with every matched spelling replaced by its term."""
        keys = [self.normalize(word.text) for word in words]
        out: list[Word] = []
        i = 0
        while i < len(words):
            match = self._match(keys, i)
            if match is None:
                out.append(words[i])
                i += 1
                continue
            size, term = match
            out.append(Word(term, words[i].start, words[i + size - 1].end))
            i += size
        return tuple(out)

    def _match(self, keys: list[str], i: int) -> tuple[int, str] | None:
        for spoken, term in self._rules:
            size = len(spoken)
            if tuple(keys[i : i + size]) == spoken:
                return size, term
        return None
