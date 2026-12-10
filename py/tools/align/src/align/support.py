"""Decides whether the audio supports a segment's text, from the model's own confidence."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence

    from align.contracts import WordTiming


class SegmentSupport:
    """Judges a segment by the mean confidence of the words the model placed in it.

    Forced alignment always places every character somewhere in the window. When the audio does
    not hold the text (silence, or a transcriber's repeated line), the placement is packed at the
    window edge with near-zero confidence, so the mean confidence is the only evidence against it.
    """

    def __init__(self, min_score: float) -> None:
        """Keeps the lowest mean confidence that counts as supported."""
        self._min_score = min_score

    def is_supported(self, timings: Sequence[WordTiming]) -> bool:
        """True when the mean score of the placed words reaches the minimum.

        A segment whose placed words carry no score has no evidence that the audio says them,
        so it is not supported.
        """
        scores = [timing.score for timing in timings if timing.score is not None]
        if not scores:
            return False
        return sum(scores) / len(scores) >= self._min_score
