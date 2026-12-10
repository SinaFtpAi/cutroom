"""The interface every engine implements."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from transcribe.audio import Samples
    from transcribe.transcript import Word


class Engine(Protocol):
    """Turns short clips (at most 30 seconds each) into timed words."""

    @property
    def name(self) -> str:
        """Short engine id written into the transcript, for example "taraneh"."""
        ...

    @property
    def model(self) -> str:
        """The model the engine runs, written into the transcript."""
        ...

    def transcribe(self, clips: list[Samples]) -> list[tuple[Word, ...]]:
        """Returns one word list per clip, with times relative to that clip's start."""
        ...
