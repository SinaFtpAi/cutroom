"""Track tests with a fake detector: sampling, scale and the document shape."""

from __future__ import annotations

from fractions import Fraction

import numpy as np
from headtrack.detect import HEAD_TOP_ABOVE_FOREHEAD_RATIO, sample_from_landmarks
from headtrack.geometry import HeadSample
from headtrack.track import track_frames
from headtrack.video import VideoInfo
from numpy.typing import NDArray

FRAME_WIDTH = 480
FRAME_HEIGHT = 270
FPS = 25.0


class FakeDetector:
    """Returns one fixed head on every sampled frame and counts the calls."""

    def __init__(self, sample: HeadSample | None) -> None:
        """Stores the sample and starts the call counter at zero."""
        self._sample = sample
        self.calls = 0

    def detect(self, frame: NDArray[np.uint8], timestamp_ms: int) -> HeadSample | None:
        """Returns the fixed sample, ignoring the frame and timestamp."""
        self.calls += 1
        return self._sample


def _frames(count: int) -> list[NDArray[np.uint8]]:
    """Returns `count` black proxy frames."""
    return [np.zeros((FRAME_HEIGHT, FRAME_WIDTH, 3), dtype=np.uint8) for _ in range(count)]


def test_sample_from_landmarks_places_the_head_above_the_forehead() -> None:
    """Face centre, hair top and pixel scale follow the face oval."""
    landmarks = [(0.4, 0.3), (0.6, 0.3), (0.5, 0.7)]
    sample = sample_from_landmarks(landmarks, 1000, 500)
    assert sample is not None
    assert sample.center_x == 500.0
    top_share = 0.3 - HEAD_TOP_ABOVE_FOREHEAD_RATIO * 0.4
    assert sample.top_y == round(top_share * 500, 1)
    assert sample.shoulder_w is None


def test_sample_from_landmarks_clamps_the_top_at_the_frame_edge() -> None:
    """A face close to the top edge never writes a negative top."""
    sample = sample_from_landmarks([(0.4, 0.02), (0.6, 0.02), (0.5, 0.6)], 1000, 500)
    assert sample is not None
    assert sample.top_y == 0.0


def test_sample_from_landmarks_returns_none_for_no_points() -> None:
    """No landmarks means no head row."""
    assert sample_from_landmarks([], 1000, 500) is None


def test_track_frames_samples_every_second_frame_and_scales_to_input() -> None:
    """Detector calls halve and the rows land in input pixels."""
    detector = FakeDetector(HeadSample(top_y=100.0, center_x=200.0, shoulder_w=None))
    info = VideoInfo(width=960, height=540, fps=Fraction(25, 1))
    document = track_frames(iter(_frames(6)), FPS, info, detector, smoothing_window=1)

    assert detector.calls == 3
    assert document["width"] == 960
    assert document["height"] == 540
    assert document["fps"] == FPS
    assert document["frames"] == [[200.0, 400.0, 0.0]] * 6


def test_track_frames_leaves_an_empty_row_when_no_face_is_found() -> None:
    """A detector returning None writes the null row, never a guessed head."""
    document = track_frames(
        iter(_frames(4)), FPS, VideoInfo(960, 540, Fraction(25, 1)), FakeDetector(None)
    )
    assert document["frames"] == [[None, None, None]] * 4


def test_track_frames_consumes_a_one_shot_generator() -> None:
    """Streaming works: a generator with no len or indexing still tracks.

    The frames are produced lazily and the detector sees each sampled one
    inside the iteration, so `track_video` never holds the whole video.
    """
    detector = FakeDetector(HeadSample(top_y=100.0, center_x=200.0, shoulder_w=None))
    one_shot = (frame for frame in _frames(5))
    document = track_frames(
        one_shot, FPS, VideoInfo(960, 540, Fraction(25, 1)), detector, smoothing_window=1
    )

    assert detector.calls == 3
    assert document["frames"] == [[200.0, 400.0, 0.0]] * 5
