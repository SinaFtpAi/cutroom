"""Local filters on search results: duration range and required tags."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from openverse.client import AudioHit


class HitFilter:
    """Keeps the hits whose duration is in range and that carry every required tag."""

    def __init__(
        self,
        min_seconds: float | None = None,
        max_seconds: float | None = None,
        required_tags: Sequence[str] = (),
    ) -> None:
        """Store the bounds (None means no bound) and the lower cased tags that must all match.

        Args:
            min_seconds: Shortest hit to keep, in seconds.
            max_seconds: Longest hit to keep, in seconds.
            required_tags: Tags every kept hit must carry.
        """
        self._min_seconds = min_seconds
        self._max_seconds = max_seconds
        self._required_tags = frozenset(tag.strip().lower() for tag in required_tags if tag.strip())

    def apply(self, hits: Sequence[AudioHit]) -> list[AudioHit]:
        """The hits that pass every filter, in their original order.

        Args:
            hits: Hits to filter.

        Returns:
            The kept hits.
        """
        return [hit for hit in hits if self._duration_ok(hit) and self._tags_ok(hit)]

    def _duration_ok(self, hit: AudioHit) -> bool:
        """True when no duration bound is set, or the hit's duration is inside the bounds."""
        if self._min_seconds is None and self._max_seconds is None:
            return True
        duration = hit.duration_seconds
        if duration is None:
            return False
        if self._min_seconds is not None and duration < self._min_seconds:
            return False
        return self._max_seconds is None or duration <= self._max_seconds

    def _tags_ok(self, hit: AudioHit) -> bool:
        """True when the hit carries every required tag."""
        present = {tag.lower() for tag in hit.tags}
        return self._required_tags <= present
