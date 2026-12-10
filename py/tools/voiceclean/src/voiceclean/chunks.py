"""Splits a long take into overlapping windows and joins the enhanced windows back together.

Kept free of the model libraries so it can be tested without downloading DeepFilterNet.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from collections.abc import Sequence

    from voiceclean.audio import Samples


@dataclass(frozen=True)
class ChunkWindow:
    """One window of samples to enhance, with the ramps that blend it into its neighbours.

    Attributes:
        start: First sample of the window, in the take.
        end: One past the last sample of the window.
        fade_in: Length of the rising ramp at the start; 0 at the beginning of the take.
        fade_out: Length of the falling ramp at the end; 0 at the end of the take.
    """

    start: int
    end: int
    fade_in: int
    fade_out: int

    def weights(self) -> Samples:
        """Returns the blend weight of every sample in the window.

        The rising ramp of one window and the falling ramp of its neighbour are the same length
        and sit on the same samples, so their weights add up to 1 everywhere.
        """
        weights = np.ones(self.end - self.start, dtype=np.float32)
        if self.fade_in:
            weights[: self.fade_in] = np.arange(self.fade_in, dtype=np.float32) / self.fade_in
        if self.fade_out:
            weights[-self.fade_out :] = (
                1 - np.arange(self.fade_out, dtype=np.float32) / self.fade_out
            )
        return weights


class ChunkPlanner:
    """Cuts a take into chunks, each widened by an overlap on both sides."""

    def __init__(self, chunk_samples: int, overlap_samples: int) -> None:
        """Checks that the overlap is positive and that two of them fit in one chunk."""
        if overlap_samples <= 0 or 2 * overlap_samples >= chunk_samples:
            msg = "overlap must be positive and less than half of the chunk"
            raise ValueError(msg)
        self._chunk = chunk_samples
        self._overlap = overlap_samples

    def plan(self, total: int) -> list[ChunkWindow]:
        """Returns the windows that cover `total` samples.

        A short remainder at the end is merged into the chunk before it, so no window is too
        small to hold its crossfade.
        """
        if total <= 0:
            msg = "There is no audio to enhance"
            raise ValueError(msg)
        ramp = 2 * self._overlap
        windows: list[ChunkWindow] = []
        for core_start, core_end in self._cores(total):
            start = max(0, core_start - self._overlap)
            end = min(total, core_end + self._overlap)
            windows.append(
                ChunkWindow(
                    start=start,
                    end=end,
                    fade_in=ramp if start > 0 else 0,
                    fade_out=ramp if end < total else 0,
                )
            )
        return windows

    def _cores(self, total: int) -> list[tuple[int, int]]:
        """Splits the take into back to back chunks, without the overlaps."""
        cores = [(s, min(s + self._chunk, total)) for s in range(0, total, self._chunk)]
        if len(cores) > 1 and cores[-1][1] - cores[-1][0] < 2 * self._overlap:
            cores.pop()
            previous_start, _ = cores.pop()
            cores.append((previous_start, total))
        return cores


class OverlapAdder:
    """Sums the crossfaded windows back into one take."""

    def assemble(
        self, total: int, windows: Sequence[ChunkWindow], outputs: Sequence[Samples]
    ) -> Samples:
        """Returns `total` samples built from the enhanced window outputs.

        Raises:
            ValueError: If an output does not match the length of its window.
        """
        result = np.zeros(total, dtype=np.float32)
        for window, output in zip(windows, outputs, strict=True):
            if output.shape[0] != window.end - window.start:
                msg = "An enhanced window has the wrong length"
                raise ValueError(msg)
            result[window.start : window.end] += output * window.weights()
        return result
