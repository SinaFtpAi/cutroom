"""Persian-safe text normalization and Ghost Editor style take scoring.

The Ghost Editor ideas are ported without its text normalization, because that normalization
strips Persian script. This module keeps Persian and Arabic letters and the zero width non
joiner (ZWNJ, U+200C) intact. It only folds the Arabic letter forms that Persian writes with
its own letters, maps Persian and Arabic digits to ASCII for comparison, and drops diacritics,
tatweel and punctuation.

Scores combine three signals:

* how much of the line's words the take actually says,
* whether the take opens with a false start or a repeated prefix,
* how cleanly the take starts and ends against the speech inside its range.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass
from typing import Final

ZWNJ: Final[str] = "\u200c"

# Arabic code points that Persian writes with its own letters. The
# mapping is left inferred: str.maketrans turns single characters
# into ordinal keys, which mypy types as dict[int, int].
ARABIC_TO_PERSIAN: Final = str.maketrans({"ي": "ی", "ك": "ک"})

# Persian (U+06F0..U+06F9) and Arabic-Indic (U+0660..U+0669) digits to ASCII.
DIGITS_TO_ASCII: Final = str.maketrans(
    "۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩",
    "01234567890123456789",
)

# Combining marks that Arabic script uses for short vowels and Quranic annotation.
DIACRITIC_RANGES: Final[tuple[tuple[int, int], ...]] = (
    (0x0610, 0x061A),
    (0x064B, 0x065F),
    (0x0670, 0x0670),
    (0x06D6, 0x06DC),
    (0x06DF, 0x06E8),
    (0x06EA, 0x06ED),
)
TATWEEL: Final[str] = "\u0640"
WHITESPACE: Final[re.Pattern[str]] = re.compile(r"\s+")

# A false start repeats at most this many leading words before the real line.
MAXIMUM_PREFIX_WORDS: Final[int] = 4
# The longest lead or tail silence that still reads clean before it starts to waste time.
CLEAN_SILENCE_SECONDS: Final[float] = 0.35
# Silence beyond this reads as a dead start or a dead tail.
MAXIMUM_CLEAN_SILENCE_SECONDS: Final[float] = 1.5

# Score weights. Coverage dominates because the take must say the line.
COVERAGE_WEIGHT: Final[float] = 0.60
SILENCE_WEIGHT: Final[float] = 0.25
FALSE_START_WEIGHT: Final[float] = 0.15
FALSE_START_PENALTY_STEP: Final[float] = 0.50


@dataclass(frozen=True)
class SilenceBounds:
    """The silence around the speech inside a take range.

    Attributes:
        lead: Seconds from the take start to the first spoken word.
        tail: Seconds from the last spoken word to the take end.
        clipped_words: Words that start before the take or end after it.
    """

    lead: float
    tail: float
    clipped_words: int


@dataclass(frozen=True)
class TakeScore:
    """One take's Ghost Editor style score against its written line.

    Attributes:
        score: The combined score from 0.0 to 1.0, rounded to three decimals.
        coverage: The share of the line's words the take says, from 0.0 to 1.0.
        silence_score: How clean the lead and tail silence are, from 0.0 to 1.0.
        repeated_prefix_words: How many leading words repeat as a false start, or 0.
        reasons: Short notes that explain the score, in reading order.
    """

    score: float
    coverage: float
    silence_score: float
    repeated_prefix_words: int
    reasons: tuple[str, ...]


def _is_diacritic(character: str) -> bool:
    """Return whether a character is an Arabic combining mark this module drops.

    Args:
        character: One character of the input text.

    Returns:
        True when the code point sits in one of the Arabic diacritic ranges.
    """
    code_point = ord(character)
    return any(low <= code_point <= high for low, high in DIACRITIC_RANGES)


def _is_droppable(character: str) -> bool:
    """Return whether normalization drops a character.

    ZWNJ survives because it is part of Persian spelling. Letters, digits and other combining
    marks survive. Punctuation, symbols, tatweel, controls and bidi formatting characters do
    not.

    Args:
        character: One character of the input text.

    Returns:
        True when the character is not needed for comparison.
    """
    if character == ZWNJ:
        return False
    if character.isspace():
        return False
    if character == TATWEEL or _is_diacritic(character):
        return True
    category = unicodedata.category(character)
    return category[0] in {"P", "S", "C"}


def normalize_text(text: str) -> str:
    """Normalize mixed Persian and Latin text for comparison without losing Persian letters.

    Persian and Arabic letters are preserved, including ZWNJ. Arabic yeh and kaf become the
    Persian letters, Persian and Arabic digits become ASCII digits, and Latin text is
    lowercased. Diacritics, tatweel, punctuation, symbols and bidi controls are removed, then
    whitespace is collapsed to one space.

    Args:
        text: The raw text, such as a transcript line, a script line or a take note.

    Returns:
        The normalized text, with ZWNJ and Persian letters intact.
    """
    # NFKC folds Arabic presentation forms into their base letters before the other steps.
    folded = unicodedata.normalize("NFKC", text)
    folded = folded.translate(ARABIC_TO_PERSIAN).translate(DIGITS_TO_ASCII)
    kept = "".join(character for character in folded if not _is_droppable(character))
    return WHITESPACE.sub(" ", kept.lower()).strip()


def tokens(text: str) -> tuple[str, ...]:
    """Split text into normalized words.

    Args:
        text: The raw text.

    Returns:
        The normalized words, in order. An empty input gives an empty tuple.
    """
    normalized = normalize_text(text)
    return tuple(normalized.split()) if normalized else ()


def _match_key(token: str) -> str:
    """Return the comparison form of one normalized word.

    The key removes ZWNJ so that a word typed with and without the joiner still matches, while
    `normalize_text` keeps the joiner in the text a reader sees.

    Args:
        token: One normalized word.

    Returns:
        The word without ZWNJ.
    """
    return token.replace(ZWNJ, "")


def comparison_tokens(text: str) -> tuple[str, ...]:
    """Return the words of text in the form used for coverage matching.

    Args:
        text: The raw text.

    Returns:
        The normalized words without ZWNJ. Empty words are dropped.
    """
    return tuple(key for token in tokens(text) if (key := _match_key(token)))


def word_overlap_coverage(target: str, candidate: str) -> float:
    """Return the share of the target line's words that the candidate says.

    Matching is a multiset intersection, so a line that repeats a word needs the take to say
    it twice. ZWNJ spellings match each other.

    Args:
        target: The written line.
        candidate: The transcript of the take.

    Returns:
        The matched share from 0.0 to 1.0. An empty target returns 0.0 because there is
        nothing to compare against.
    """
    target_words = comparison_tokens(target)
    if not target_words:
        return 0.0
    remaining = Counter(comparison_tokens(candidate))
    matched = 0
    for word in target_words:
        if remaining[word] > 0:
            remaining[word] -= 1
            matched += 1
    return matched / len(target_words)


def repeated_prefix_length(tokens_in_take: tuple[str, ...]) -> int:
    """Return how many leading words repeat as a false start.

    The check looks for an immediately repeated run of one to four words, such as
    ``سلام سلام SQLite`` or ``من فکر من فکر می‌کنم``. It also treats a short leading fragment
    that the next word completes as a false start, such as ``می می‌روم``.

    Args:
        tokens_in_take: The normalized words of a take.

    Returns:
        The number of leading words to discount, or 0 when the take opens cleanly.
    """
    longest_run = min(MAXIMUM_PREFIX_WORDS, len(tokens_in_take) // 2)
    for run_length in range(1, longest_run + 1):
        if tokens_in_take[:run_length] == tokens_in_take[run_length : 2 * run_length]:
            return run_length

    # A one word fragment that the next word completes is also a false start, but a one
    # letter word such as the Persian conjunction "و" is too common to count.
    if (
        len(tokens_in_take) >= 2
        and len(tokens_in_take[0]) >= 2
        and tokens_in_take[1].startswith(tokens_in_take[0])
        and tokens_in_take[0] != tokens_in_take[1]
    ):
        return 1
    return 0


def silence_bounds(
    start: float, end: float, word_spans: tuple[tuple[float, float], ...]
) -> SilenceBounds:
    """Measure the silence and clipping around the speech inside a take range.

    Args:
        start: The take start in seconds.
        end: The take end in seconds.
        word_spans: The start and end times of every word that overlaps the take.

    Returns:
        The measured bounds. With no words, the whole range counts as one dead lead.
    """
    if not word_spans:
        return SilenceBounds(lead=max(0.0, end - start), tail=0.0, clipped_words=0)

    first_start = min(word_start for word_start, _ in word_spans)
    last_end = max(word_end for _, word_end in word_spans)
    clipped = sum(
        1
        for word_start, word_end in word_spans
        if word_start < start - 1e-6 or word_end > end + 1e-6
    )
    return SilenceBounds(
        lead=max(0.0, first_start - start),
        tail=max(0.0, end - last_end),
        clipped_words=clipped,
    )


def silence_score(bounds: SilenceBounds) -> float:
    """Score how clean the lead and tail silence are.

    A clipped word scores zero because the take cuts speech. Lead and tail each score 1.0 up
    to `CLEAN_SILENCE_SECONDS`, then fall linearly to 0.0 at
    `MAXIMUM_CLEAN_SILENCE_SECONDS`.

    Args:
        bounds: The measured silence bounds.

    Returns:
        The score from 0.0 to 1.0.
    """
    if bounds.clipped_words > 0:
        return 0.0

    def one_side(seconds: float) -> float:
        if seconds <= CLEAN_SILENCE_SECONDS:
            return 1.0
        if seconds >= MAXIMUM_CLEAN_SILENCE_SECONDS:
            return 0.0
        remaining = MAXIMUM_CLEAN_SILENCE_SECONDS - seconds
        span = MAXIMUM_CLEAN_SILENCE_SECONDS - CLEAN_SILENCE_SECONDS
        return remaining / span

    return (one_side(bounds.lead) + one_side(bounds.tail)) / 2.0


def score_take(
    script: str,
    text: str,
    word_spans: tuple[tuple[float, float], ...],
    start: float,
    end: float,
) -> TakeScore:
    """Score one take against its written line with the Ghost Editor signals.

    Args:
        script: The line as written.
        text: The transcript excerpt spoken inside the take.
        word_spans: The start and end times of every word that overlaps the take.
        start: The take start in seconds.
        end: The take end in seconds.

    Returns:
        The combined score with its parts and short reasons.
    """
    coverage = word_overlap_coverage(script, text)
    take_words = tokens(text)
    repeated_words = repeated_prefix_length(take_words)
    bounds = silence_bounds(start, end, word_spans)
    bounds_score = silence_score(bounds)
    penalty = min(1.0, FALSE_START_PENALTY_STEP * repeated_words)

    combined = (
        COVERAGE_WEIGHT * coverage
        + SILENCE_WEIGHT * bounds_score
        + FALSE_START_WEIGHT * (1.0 - penalty)
    )

    reasons: list[str] = []
    if coverage < 0.999:
        reasons.append(f"says {coverage:.0%} of the line")
    if repeated_words:
        reasons.append(f"repeats the first {repeated_words} word(s)")
    if bounds.clipped_words:
        reasons.append(f"cuts {bounds.clipped_words} word(s) at the edges")
    elif bounds.lead > CLEAN_SILENCE_SECONDS or bounds.tail > CLEAN_SILENCE_SECONDS:
        reasons.append(
            f"silence lead {bounds.lead:.2f}s, tail {bounds.tail:.2f}s"
        )

    return TakeScore(
        score=round(combined, 3),
        coverage=round(coverage, 3),
        silence_score=round(bounds_score, 3),
        repeated_prefix_words=repeated_words,
        reasons=tuple(reasons),
    )
