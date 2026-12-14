"""Tracks the head through a video and writes the existing head JSON shape.

The detector runs every ``sample_every`` frame on the 480p proxy, then the
sparse rows are interpolated, smoothed and scaled back to the input video's
pixels. A detector is any object with ``detect(frame, timestamp_ms)``, so
the unit tests run the whole track on a fake without MediaPipe installed.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

from headtrack.geometry import (
    DEFAULT_MAX_GAP_FRAMES,
    build_document,
    fill_gaps,
    scale_rows,
    smooth_rows,
)
from headtrack.video import DEFAULT_PROXY_HEIGHT, FrameReader, VideoProbe
from headtrack.video import VideoInfo as ProbedVideo

if TYPE_CHECKING:
    from collections.abc import Iterable
    from pathlib import Path

    import numpy as np
    from numpy.typing import NDArray

    from headtrack.geometry import HeadSample

# Default centred moving-average window of the smoothing pass, in frames:
# five frames at 25 fps is 200 ms, short enough to follow a turn and long
# enough to hide a one-frame landmark jump. It is a mean, not a median:
# see `smooth_rows` for why this track smooths where the matte track does
# not.
DEFAULT_SMOOTHING_WINDOW = 5

# The matte-based head track samples every frame; the face track samples
# every second frame because MediaPipe tracks the face between calls.
DEFAULT_SAMPLE_EVERY = 2

# Milliseconds per second, for the video-mode timestamps.
MS_PER_SECOND = 1000


class HeadDetector(Protocol):
    """One face detector the track can drive."""

    def detect(self, frame: NDArray[np.uint8], timestamp_ms: int) -> HeadSample | None:
        """Returns the head in one BGR frame, or None when no face is found."""
        ...


def track_frames(
    frames: Iterable[NDArray[np.uint8]],
    fps: float,
    info: ProbedVideo,
    detector: HeadDetector,
    sample_every: int = DEFAULT_SAMPLE_EVERY,
    smoothing_window: int = DEFAULT_SMOOTHING_WINDOW,
    max_gap_frames: int = DEFAULT_MAX_GAP_FRAMES,
) -> dict[str, object]:
    """Runs the detector on a decoded video and returns the head document.

    Args:
        frames: BGR frames at the proxy size, in order. Consumed one at a
            time, so a streaming reader never materializes the whole video;
            only the sparse detected rows are held.
        fps: Frame rate of the input video.
        info: Input video size, which the rows are scaled back to.
        detector: Face detector in video mode.
        sample_every: Run the detector every this many frames.
        smoothing_window: Odd moving-average window, in frames.
        max_gap_frames: Longest gap that is interpolated, in frames.

    Returns:
        The head JSON document in the matte-based track's shape.
    """
    sparse: list[tuple[float, float, float] | None] = []
    proxy_width = info.width
    frame_count = 0
    for index, frame in enumerate(frames):
        if index == 0:
            proxy_width = int(frame.shape[1])
        frame_count = index + 1
        if index % sample_every == 0:
            sample = detector.detect(frame, round(index / fps * MS_PER_SECOND))
            sparse.append(None if sample is None else sample.as_row())
    rows = smooth_rows(
        fill_gaps(sparse, sample_every, max_gap_frames, frame_count), smoothing_window
    )
    factor = info.width / proxy_width if proxy_width else 1.0
    return build_document(fps, info.width, info.height, scale_rows(rows, factor))


def track_video(
    source: Path,
    detector: HeadDetector,
    sample_every: int = DEFAULT_SAMPLE_EVERY,
    smoothing_window: int = DEFAULT_SMOOTHING_WINDOW,
    proxy_height: int = DEFAULT_PROXY_HEIGHT,
    max_gap_frames: int = DEFAULT_MAX_GAP_FRAMES,
) -> dict[str, object]:
    """Decodes a video at the proxy size and returns its head document.

    Args:
        source: Input video file.
        detector: Face detector in video mode.
        sample_every: Run the detector every this many frames.
        smoothing_window: Odd moving-average window, in frames.
        proxy_height: Proxy height the video is decoded at.
        max_gap_frames: Longest gap that is interpolated, in frames.

    Returns:
        The head JSON document in the matte-based track's shape.
    """
    info = VideoProbe().read(source)
    reader = FrameReader(source, info, proxy_height)
    # Stream the decode: the detector runs inside the iteration and only
    # sparse rows are collected, so a multi-minute reel fits the node's
    # memory cap instead of holding every proxy frame in RAM.
    return track_frames(
        reader.frames(),
        float(info.fps),
        info,
        detector,
        sample_every,
        smoothing_window,
        max_gap_frames,
    )
