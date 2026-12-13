"""Head JSON geometry: one row per frame, gap filling and smoothing.

The document this package writes is the shape the matte-based head track
already writes (`py/tools/matte/src/matte/head.py`):
``{"fps", "width", "height", "frames": [[top_y, center_x, shoulder_w], ...]}``.
The MediaPipe detector runs every second frame, so this module owns the
deterministic steps between the sparse detections and that document:
linear interpolation, a gap limit, a centred moving average, and the
scale back from the 480p proxy to the input video's pixels.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

# One measured row: top of the head (y), head centre (x), shoulder width.
HeadRow = tuple[float, float, float]

# Coordinates in the head JSON are written to a tenth of a pixel, the same
# precision the matte-based track uses.
ROW_DECIMALS = 1

# The detector looks at every second frame by default; a gap longer than
# this many frames stays empty instead of inventing a head across a cut
# or a long occlusion.
DEFAULT_MAX_GAP_FRAMES = 60


@dataclass(frozen=True)
class HeadSample:
    """One detected head in proxy pixels.

    Every field is None when the detector found no face in the frame.

    Attributes:
        top_y: Top of the head in proxy pixels, or None.
        center_x: Head centre in proxy pixels, or None.
        shoulder_w: Shoulder width in proxy pixels, or None.
    """

    top_y: float | None
    center_x: float | None
    shoulder_w: float | None

    def as_row(self) -> HeadRow | None:
        """Returns the row as floats, or None when the sample is empty."""
        if self.top_y is None or self.center_x is None:
            return None
        return (self.top_y, self.center_x, self.shoulder_w or 0.0)


def _detected(row: HeadRow | None) -> HeadRow | None:
    """Returns the row when it names a head centre, else None."""
    return row if row is not None else None


def fill_gaps(
    sparse: Sequence[HeadRow | None],
    sample_every: int,
    max_gap_frames: int = DEFAULT_MAX_GAP_FRAMES,
    frame_count: int | None = None,
) -> list[HeadRow | None]:
    """Interpolates the frames between detections.

    ``sparse`` holds one entry per sampled frame (frame 0, ``sample_every``,
    ``2 * sample_every``, ...). The returned list holds one entry per video
    frame. A gap between two detections is filled linearly when it is no
    longer than ``max_gap_frames``, so a cut or a long occlusion stays
    empty. Leading and trailing frames hold the nearest detection for one
    sample step only, then stay empty.

    Args:
        sparse: Detected rows, in sample order, None where no face was found.
        sample_every: Frames between two sampled frames, at least 1.
        max_gap_frames: Longest gap that is interpolated, in frames.
        frame_count: Actual frame count, when the video has trailing frames
            past the last sampled one. Defaults to the last sampled frame.

    Returns:
        One row or None per video frame.
    """
    if sample_every < 1:
        msg = "sample_every must be at least 1"
        raise ValueError(msg)
    detected = [_detected(row) for row in sparse]
    last_sampled = (len(detected) - 1) * sample_every
    rows: list[HeadRow | None] = [None] * (last_sampled + 1)
    for sample_index, row in enumerate(detected):
        if row is not None:
            rows[sample_index * sample_every] = row
    # Fill between two known samples, and hold the first/last sample for
    # one step on each side so a face that starts late still has a head.
    previous_index = next((i for i, row in enumerate(detected) if row is not None), None)
    if previous_index is None:
        return _pad_tail(rows, detected, sample_every, frame_count)
    _hold_edge(rows, detected, previous_index, sample_every, forward=False)
    for sample_index in range(previous_index + 1, len(detected)):
        row = detected[sample_index]
        if row is None:
            continue
        start = previous_index * sample_every
        end = sample_index * sample_every
        if end - start <= max_gap_frames:
            _interpolate(rows, detected[previous_index], row, start, end)
        previous_index = sample_index
    _hold_edge(rows, detected, previous_index, sample_every, forward=True)
    return _pad_tail(rows, detected, sample_every, frame_count)


def _pad_tail(
    rows: list[HeadRow | None],
    detected: Sequence[HeadRow | None],
    sample_every: int,
    frame_count: int | None,
) -> list[HeadRow | None]:
    """Extends the list to the real frame count, holding the last row once."""
    if frame_count is None or frame_count <= len(rows):
        return rows
    last_row = next((row for row in reversed(detected) if row is not None), None)
    for frame in range(len(rows), frame_count):
        offset = frame - len(rows)
        rows.append(last_row if last_row is not None and offset < sample_every else None)
    return rows



def _hold_edge(
    rows: list[HeadRow | None],
    detected: Sequence[HeadRow | None],
    sample_index: int,
    sample_every: int,
    *,
    forward: bool,
) -> None:
    """Holds one edge detection for one sample step on its empty side."""
    row = detected[sample_index]
    if row is None:
        return
    step = 1 if forward else -1
    for offset in range(1, sample_every):
        frame = sample_index * sample_every + step * offset
        if 0 <= frame < len(rows):
            rows[frame] = row


def _interpolate(
    rows: list[HeadRow | None],
    start_row: HeadRow,
    end_row: HeadRow,
    start_frame: int,
    end_frame: int,
) -> None:
    """Writes the linear blend between two detected rows into a gap."""
    span = end_frame - start_frame
    for frame in range(start_frame + 1, end_frame):
        share = (frame - start_frame) / span
        rows[frame] = tuple(
            start + (end - start) * share for start, end in zip(start_row, end_row, strict=True)
        )


def smooth_rows(
    rows: Sequence[HeadRow | None],
    window: int = 5,
) -> list[HeadRow | None]:
    """Averages each row with its detected neighbours in a centred window.

    A one-frame spike (a landmark jump) is spread over the window instead of
    moving the crop for one frame. ``window`` must be odd; 1 keeps the rows
    unchanged. An empty row stays empty, and a row with no detected
    neighbour in the window stays empty too.

    Args:
        rows: One row or None per video frame.
        window: Odd number of frames to average over.

    Returns:
        Smoothed rows, one per input row.
    """
    if window < 1 or window % 2 == 0:
        msg = "window must be an odd number of frames"
        raise ValueError(msg)
    if window == 1:
        return list(rows)
    radius = window // 2
    smoothed: list[HeadRow | None] = []
    for index, row in enumerate(rows):
        if row is None:
            smoothed.append(None)
            continue
        neighbours = [
            candidate
            for candidate in rows[max(0, index - radius) : index + radius + 1]
            if candidate is not None
        ]
        count = len(neighbours)
        smoothed.append(
            (
                round(sum(candidate[0] for candidate in neighbours) / count, ROW_DECIMALS),
                round(sum(candidate[1] for candidate in neighbours) / count, ROW_DECIMALS),
                round(sum(candidate[2] for candidate in neighbours) / count, ROW_DECIMALS),
            )
        )
    return smoothed


def scale_rows(rows: Iterable[HeadRow | None], factor: float) -> list[HeadRow | None]:
    """Scales rows from proxy pixels to the input video's pixels.

    Args:
        rows: Rows in proxy pixels.
        factor: Input width divided by proxy width.

    Returns:
        Rows in input pixels, rounded to a tenth of a pixel.
    """
    scaled: list[HeadRow | None] = []
    for row in rows:
        if row is None:
            scaled.append(None)
            continue
        scaled.append(tuple(round(value * factor, ROW_DECIMALS) for value in row))  # type: ignore[arg-type]
    return scaled


def build_document(
    fps: float,
    width: int,
    height: int,
    rows: Iterable[HeadRow | None],
) -> dict[str, object]:
    """Builds the head JSON document in the matte-based track's shape.

    An undetected frame is written as ``[null, null, null]``, the same
    empty row the matte-based track writes when no person is in the frame.

    Args:
        fps: Frame rate of the input video.
        width: Input video width in pixels.
        height: Input video height in pixels.
        rows: One row or None per frame, in input pixels.

    Returns:
        The document `{"fps", "width", "height", "frames"}`.
    """
    frames: list[list[float | None]] = [
        [None, None, None] if row is None else [row[0], row[1], row[2]] for row in rows
    ]
    return {"fps": float(fps), "width": width, "height": height, "frames": frames}
