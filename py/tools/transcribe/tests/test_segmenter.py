from transcribe.segmenter import SegmentPlanner, Span


def test_merges_spans_separated_by_a_short_pause() -> None:
    planner = SegmentPlanner(max_segment_s=28, merge_gap_s=0.8)
    assert planner.plan([Span(0, 2), Span(2.5, 4)]) == [Span(0, 4)]


def test_keeps_spans_apart_after_a_long_pause() -> None:
    planner = SegmentPlanner(max_segment_s=28, merge_gap_s=0.8)
    assert planner.plan([Span(0, 2), Span(4, 6)]) == [Span(0, 2), Span(4, 6)]


def test_never_merges_past_the_length_limit() -> None:
    planner = SegmentPlanner(max_segment_s=5, merge_gap_s=1)
    assert planner.plan([Span(0, 3), Span(3.2, 6)]) == [Span(0, 3), Span(3.2, 6)]


def test_splits_a_long_span_into_equal_parts() -> None:
    planner = SegmentPlanner(max_segment_s=10, merge_gap_s=0)
    parts = planner.plan([Span(0, 25)])
    assert len(parts) == 3
    assert all(abs(p.length - 25 / 3) < 1e-9 for p in parts)
    assert parts[0].start == 0
    assert parts[-1].end == 25


def test_sorts_spans_first() -> None:
    planner = SegmentPlanner(max_segment_s=28, merge_gap_s=0.1)
    assert planner.plan([Span(5, 6), Span(0, 1)]) == [Span(0, 1), Span(5, 6)]
