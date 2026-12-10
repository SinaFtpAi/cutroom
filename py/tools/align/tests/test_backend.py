"""Tests for the CTC trellis, backtrack and word grouping in `align.backend`.

The model itself is covered by the @real reel-15 test in
`packages/nodes/test/align.real.test.ts`; here a hand-built emission
matrix (log probabilities over a 3-token vocabulary: blank 0, "a" 1,
"|" 2) drives the path code, so no weights or GPU are needed.
"""

from __future__ import annotations

import torch

from align.backend import _backtrack, _merge_repeats, _trellis, _word_timings

BLANK = 0
FILLER = -20.0  # log probability of a token that never fires
STRONG = -0.1  # log probability of the token a frame is meant to say


def emission(frames: list[int]) -> torch.Tensor:
    """Builds one log-probability row per frame, strong on the frame's token."""
    rows = []
    for token in frames:
        row = [FILLER, FILLER, FILLER]
        row[token] = STRONG
        rows.append(row)
    return torch.tensor(rows)


def test_backtrack_recovers_the_spoken_token_order() -> None:
    # Frames say: blank, a, blank, |, blank, a  ->  path tokens a, |, a.
    matrix = emission([BLANK, 1, BLANK, 2, BLANK, 1])
    tokens = [1, 2, 1]

    path = _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK)

    assert path is not None
    assert [point.token_index for point in path] == [0, 0, 1, 1, 2]


def test_backtrack_fails_when_frames_cannot_cover_the_tokens() -> None:
    # One frame can carry at most one token change, so three tokens need
    # more frames than this emission has.
    matrix = emission([1, 1])
    tokens = [1, 2, 1]

    assert _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK) is None


def test_merge_repeats_means_the_score_over_a_characters_frames() -> None:
    matrix = emission([BLANK, 1, BLANK, 2, BLANK, 1])
    tokens = [1, 2, 1]
    path = _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK)
    assert path is not None

    segments = _merge_repeats(path, "a|a")

    assert [(seg.label, seg.start, seg.end) for seg in segments] == [
        ("a", 1, 3),
        ("|", 3, 5),
        ("a", 5, 6),
    ]
    assert all(seg.score > 0.8 for seg in segments)


def test_word_timings_span_first_to_last_char_and_average_char_scores() -> None:
    matrix = emission([BLANK, 1, BLANK, 2, BLANK, 1])
    tokens = [1, 2, 1]
    path = _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK)
    assert path is not None
    segments = _merge_repeats(path, "a|a")

    timings = _word_timings(segments, window_start=10.0, window_duration=6.0, frame_count=6)

    assert len(timings) == 2
    assert (timings[0].start, timings[0].end) == (11.0, 13.0)
    assert (timings[1].start, timings[1].end) == (15.0, 16.0)
    assert all(timing.score is not None and timing.score > 0.8 for timing in timings)
