"""Turns detected speech spans into segments the model can decode in one pass."""

from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class Span:
    """A stretch of audio in seconds."""

    start: float
    end: float

    @property
    def length(self) -> float:
        """The span's duration in seconds."""
        return self.end - self.start


class SegmentPlanner:
    """Merges nearby speech spans and splits long ones.

    Whisper sees at most 30 seconds at a time. Spans separated by a short pause are
    decoded together (more context, fewer cuts mid sentence) as long as the merged span
    stays under the limit. A single span longer than the limit is cut into equal parts.
    """

    def __init__(self, max_segment_s: float, merge_gap_s: float) -> None:
        """Takes the segment length limit and the pause below which spans merge."""
        self._max = max_segment_s
        self._gap = merge_gap_s

    def plan(self, spans: list[Span]) -> list[Span]:
        """Returns ordered segments, each at most `max_segment_s` long."""
        pieces = [
            piece for span in sorted(spans, key=lambda s: s.start) for piece in self._split(span)
        ]
        merged: list[Span] = []
        for piece in pieces:
            if merged and self._joins(merged[-1], piece):
                merged[-1] = Span(merged[-1].start, piece.end)
            else:
                merged.append(piece)
        return merged

    def _joins(self, last: Span, piece: Span) -> bool:
        return piece.start - last.end < self._gap and piece.end - last.start <= self._max

    def _split(self, span: Span) -> list[Span]:
        if span.length <= self._max:
            return [span]
        parts = math.ceil(span.length / self._max)
        step = span.length / parts
        return [Span(span.start + i * step, span.start + (i + 1) * step) for i in range(parts)]
