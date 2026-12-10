"""Tests for the matte head measurer on synthetic alpha frames."""

from typing import Any

import numpy as np
from matte.config import DEFAULT_CONFIG, SettingsLoader
from matte.head import HeadMeasurer
from numpy.typing import NDArray

FRAME = 1000
PERSON = 255


def _measurer() -> HeadMeasurer:
    return HeadMeasurer(SettingsLoader(DEFAULT_CONFIG).load().head)


def _blank(height: int = FRAME) -> NDArray[Any]:
    return np.zeros((height, FRAME), dtype=np.uint8)


def test_top_center_and_shoulders_come_from_the_person_pixels() -> None:
    """Measure the top, center, and shoulders from the person pixels."""
    alpha = _blank()
    # Stray rows and pixels that must not count as the top of the head:
    alpha[50, 10] = PERSON  # outside the middle 70 percent of the width
    alpha[100, 300:320] = PERSON  # 20 of 700 pixels in the band is 2.9 percent, under 3 percent
    alpha[470, 100] = PERSON  # below the 260 px head band, so it must not move the center
    # The head: top at row 200, columns 400 to 599.
    alpha[200:500, 400:600] = PERSON
    # The shoulder row sits 600 px under the top, spanning columns 200 to 799.
    alpha[800, 200:800] = PERSON

    row = _measurer().measure(alpha)

    assert row.top_y == 200
    assert row.center_x == 499.5
    assert row.shoulder_w == 600


def test_shoulder_width_is_the_widest_unbroken_run_not_the_extent() -> None:
    """Measure the torso run, not the widest extent across gaps."""
    alpha = _blank()
    alpha[200:500, 400:600] = PERSON
    # Torso: 600 px in one run. An arm 900 px to the left, separated by a gap, must not widen it.
    alpha[800, 200:800] = PERSON
    alpha[800, 50:90] = PERSON
    alpha[800, 900:950] = PERSON

    row = _measurer().measure(alpha)

    assert row.shoulder_w == 600


def test_a_frame_without_a_person_gives_no_values() -> None:
    """Give no values for a frame with nobody in it."""
    row = _measurer().measure(_blank())
    assert row.as_list() == [None, None, None]


def test_a_shoulder_row_below_the_frame_is_left_empty() -> None:
    """Leave the shoulder width empty below the frame edge."""
    alpha = _blank(height=500)
    alpha[200:300, 400:600] = PERSON

    row = _measurer().measure(alpha)

    assert row.top_y == 200
    assert row.center_x == 499.5
    assert row.shoulder_w is None
