"""Pure geometry tests: interpolation, smoothing, scale and the JSON shape."""

from __future__ import annotations

import pytest
from headtrack.geometry import (
    build_document,
    fill_gaps,
    scale_rows,
    smooth_rows,
)


def test_fill_gaps_interpolates_between_detections() -> None:
    """A four-frame gap blends top, centre and shoulder width linearly."""
    rows = fill_gaps([(10.0, 20.0, 30.0), None, (50.0, 60.0, 70.0)], sample_every=2)
    assert rows[0] == (10.0, 20.0, 30.0)
    assert rows[1] == (20.0, 30.0, 40.0)
    assert rows[2] == (30.0, 40.0, 50.0)
    assert rows[3] == (40.0, 50.0, 60.0)
    assert rows[4] == (50.0, 60.0, 70.0)


def test_fill_gaps_leaves_a_long_gap_empty() -> None:
    """A gap over max_gap_frames is not invented across a cut."""
    rows = fill_gaps(
        [(10.0, 20.0, 30.0), None, None, (50.0, 60.0, 70.0)],
        sample_every=2,
        max_gap_frames=4,
    )
    assert rows[0] == (10.0, 20.0, 30.0)
    assert rows[2] is None and rows[4] is None
    assert rows[6] == (50.0, 60.0, 70.0)


def test_fill_gaps_holds_one_edge_sample_and_leaves_the_rest_empty() -> None:
    """A face that starts late is held for one sample step, then empty."""
    rows = fill_gaps([None, (10.0, 20.0, 30.0), None], sample_every=2)
    assert rows[0] is None
    assert rows[2] == (10.0, 20.0, 30.0)
    assert rows[3] == (10.0, 20.0, 30.0)
    assert rows[4] is None


def test_fill_gaps_holds_the_tail_one_step_then_leaves_the_rest_empty() -> None:
    """Frames past the last sample hold one step only, never forever.

    Regression: the tail offset was recomputed from the growing list, so it
    stayed 0 and every trailing frame repeated the last detection.
    """
    rows = fill_gaps([(10.0, 20.0, 30.0)], sample_every=2, frame_count=6)
    assert rows[0] == (10.0, 20.0, 30.0)
    assert rows[1] == (10.0, 20.0, 30.0)
    assert rows[2] == (10.0, 20.0, 30.0)
    assert rows[3] is None and rows[4] is None and rows[5] is None
    assert len(rows) == 6


def test_fill_gaps_holds_the_tail_one_step_with_a_wider_step() -> None:
    """A three-frame step holds exactly three trailing frames."""
    rows = fill_gaps([(10.0, 20.0, 30.0)], sample_every=3, frame_count=8)
    assert rows[1] == rows[2] == rows[3] == (10.0, 20.0, 30.0)
    assert rows[4] is None and rows[7] is None


def test_fill_gaps_rejects_a_zero_step() -> None:
    """A step below one frame cannot produce a frame list."""
    with pytest.raises(ValueError, match="sample_every"):
        fill_gaps([(1.0, 2.0, 3.0)], sample_every=0)


def test_smooth_rows_spreads_a_one_frame_spike() -> None:
    """The spike frame drops towards its neighbours instead of jumping 90 px."""
    rows = smooth_rows(
        [(10.0, 30.0, 40.0), (10.0, 30.0, 40.0), (100.0, 30.0, 40.0), (10.0, 30.0, 40.0)],
        3,
    )
    assert rows[2] == (40.0, 30.0, 40.0)
    assert rows[1] == (40.0, 30.0, 40.0)


def test_smooth_rows_keeps_empty_frames_empty() -> None:
    """Smoothing never fills a frame the tracker left empty."""
    assert smooth_rows([None, (10.0, 20.0, 30.0)], 3) == [None, (10.0, 20.0, 30.0)]


def test_smooth_rows_requires_an_odd_window() -> None:
    """An even window has no centre frame and is refused."""
    with pytest.raises(ValueError, match="odd"):
        smooth_rows([(1.0, 2.0, 3.0)], 2)


def test_scale_rows_scales_to_input_pixels() -> None:
    """Proxy rows are multiplied by the input-to-proxy factor."""
    assert scale_rows([(10.0, 20.5, 30.0), None], 2.0) == [
        (20.0, 41.0, 60.0),
        None,
    ]


def test_build_document_writes_an_empty_row_for_an_undetected_frame() -> None:
    """The document keeps the matte-based track's keys and null row."""
    document = build_document(25.0, 1080, 1920, [(100.0, 540.0, 300.0), None])
    assert document == {
        "fps": 25.0,
        "width": 1080,
        "height": 1920,
        "frames": [[100.0, 540.0, 300.0], [None, None, None]],
    }
