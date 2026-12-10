"""Tests for the chunk planner and overlap adder (no model needed)."""

import numpy as np
import pytest
from voiceclean.chunks import ChunkPlanner, ChunkWindow, OverlapAdder

CHUNK = 100
OVERLAP = 10


def test_windows_cover_the_take_with_crossfades_only_inside_it() -> None:
    """Windows cover the take, with crossfade ramps only between neighbours."""
    windows = ChunkPlanner(CHUNK, OVERLAP).plan(250)
    assert [(w.start, w.end) for w in windows] == [(0, 110), (90, 210), (190, 250)]
    assert [w.fade_in for w in windows] == [0, 20, 20]
    assert [w.fade_out for w in windows] == [20, 20, 0]


def test_a_short_remainder_is_merged_into_the_chunk_before_it() -> None:
    """A final piece too small for its crossfades merges into the chunk before it."""
    windows = ChunkPlanner(CHUNK, OVERLAP).plan(205)
    assert [(w.start, w.end) for w in windows] == [(0, 110), (90, 205)]


def test_a_take_shorter_than_one_chunk_is_one_window() -> None:
    """A take shorter than one chunk is a single window with no ramps."""
    windows = ChunkPlanner(CHUNK, OVERLAP).plan(40)
    assert windows == [ChunkWindow(start=0, end=40, fade_in=0, fade_out=0)]


def test_overlapping_weights_add_up_to_one() -> None:
    """Reassembling ones through the crossfades gives ones everywhere."""
    total = 250
    windows = ChunkPlanner(CHUNK, OVERLAP).plan(total)
    ones = [np.ones(w.end - w.start, dtype=np.float32) for w in windows]
    rebuilt = OverlapAdder().assemble(total, windows, ones)
    assert np.allclose(rebuilt, 1.0)


def test_assembling_identity_outputs_reproduces_the_input() -> None:
    """Feeding each window back unchanged reproduces the input signal."""
    total = 250
    signal = np.linspace(-1, 1, total, dtype=np.float32)
    windows = ChunkPlanner(CHUNK, OVERLAP).plan(total)
    pieces = [signal[w.start : w.end] for w in windows]
    assert np.allclose(OverlapAdder().assemble(total, windows, pieces), signal, atol=1e-6)


def test_the_planner_rejects_an_overlap_that_does_not_fit_twice() -> None:
    """An overlap that does not fit twice inside a chunk is rejected."""
    with pytest.raises(ValueError, match="overlap"):
        ChunkPlanner(chunk_samples=100, overlap_samples=50)


def test_the_adder_rejects_an_output_of_the_wrong_length() -> None:
    """An enhanced window whose length differs from its window is rejected."""
    windows = ChunkPlanner(CHUNK, OVERLAP).plan(250)
    with pytest.raises(ValueError, match="wrong length"):
        OverlapAdder().assemble(250, windows, [np.zeros(5, dtype=np.float32)] * 3)
