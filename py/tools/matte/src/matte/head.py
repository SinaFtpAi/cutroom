"""Reads the head and shoulders of the person from an alpha matte, frame by frame."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from matte.video import FrameReader, VideoProbe

if TYPE_CHECKING:
    from pathlib import Path

    from numpy.typing import NDArray

    from matte.config import HeadSettings

# The alpha is stored as bytes, so the threshold from the config is scaled to the 0 to 255 range.
UINT8_MAX = 255
CENTER_DECIMALS = 1


@dataclass(frozen=True)
class HeadRow:
    """One frame: the top of the head (y), the head center (x) and the shoulder width.

    All values are pixels of the alpha video. Every field is None when the frame has no person.
    """

    top_y: int | None
    center_x: float | None
    shoulder_w: int | None

    def as_list(self) -> list[int | float | None]:
        """Returns the row in the JSON layout `[top_y, center_x, shoulder_w]`."""
        return [self.top_y, self.center_x, self.shoulder_w]


class HeadMeasurer:
    """Finds the top of the head, the head center and the shoulder width in one alpha frame."""

    def __init__(self, settings: HeadSettings) -> None:
        """Keeps the thresholds and the band sizes from the config."""
        self._settings = settings

    def measure(self, alpha: NDArray[Any]) -> HeadRow:
        """Measures one (height, width) uint8 alpha frame."""
        mask = alpha > self._settings.alpha_threshold * UINT8_MAX
        top = self._find_top(mask)
        if top is None:
            return HeadRow(top_y=None, center_x=None, shoulder_w=None)
        return HeadRow(
            top_y=top,
            center_x=self._center_x(mask, top),
            shoulder_w=self._shoulder_width(mask, top),
        )

    def _find_top(self, mask: NDArray[Any]) -> int | None:
        """Returns the first row where enough of the middle band is person, or None."""
        width = mask.shape[1]
        margin = round(self._settings.side_margin * width)
        band = mask[:, margin : width - margin]
        coverage = np.count_nonzero(band, axis=1) / band.shape[1]
        hits = np.flatnonzero(coverage >= self._settings.row_min_coverage)
        return int(hits[0]) if hits.size else None

    def _center_x(self, mask: NDArray[Any], top: int) -> float | None:
        """Mean x of the person pixels in the band of rows that starts at the top of the head."""
        band = mask[top : top + self._settings.head_band_px]
        _rows, cols = np.nonzero(band)
        if cols.size == 0:
            return None
        return round(float(cols.mean()), CENTER_DECIMALS)

    def _shoulder_width(self, mask: NDArray[Any], top: int) -> int | None:
        """Length of the widest unbroken run of person pixels in the shoulder row (the torso).

        The extent would also count an arm or a stray pixel across a gap, so it is not used.
        """
        row = top + self._settings.shoulder_offset_px
        if row >= mask.shape[0]:
            return None
        return _widest_run(mask[row])


def _widest_run(row: NDArray[Any]) -> int | None:
    """Length of the longest run of consecutive True values in a 1-D bool array, or None."""
    padded = np.concatenate(([False], row, [False])).astype(np.int8)
    edges = np.diff(padded)
    starts = np.flatnonzero(edges == 1)
    ends = np.flatnonzero(edges == -1)
    if starts.size == 0:
        return None
    return int((ends - starts).max())


class HeadTrack:
    """Measures every frame of an alpha video and builds the JSON document."""

    def __init__(self, settings: HeadSettings) -> None:
        """Keeps the head settings used for every frame."""
        self._settings = settings

    def measure_video(self, alpha_video: Path) -> dict[str, object]:
        """Returns `{fps, width, height, frames: [[top_y, center_x, shoulder_w], ...]}`."""
        info = VideoProbe().read(alpha_video)
        measurer = HeadMeasurer(self._settings)
        rows = [
            measurer.measure(frame).as_list()
            for frame in FrameReader(alpha_video, info, pix_fmt="gray", channels=1)
        ]
        return {
            "fps": float(info.fps),
            "width": info.width,
            "height": info.height,
            "frames": rows,
        }

    @staticmethod
    def to_json(document: dict[str, object]) -> str:
        """Serializes the document on one line, without spaces."""
        return json.dumps(document, separators=(",", ":"))
