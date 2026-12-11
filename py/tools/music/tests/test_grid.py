"""Tests for the robust beat-grid fit, bar-one choice and loop plan (P6.02)."""

import pytest
from music.grid import (
    choose_bar_offset,
    fit_beat_grid,
    plan_loop,
    snap_section_to_bars,
)
from music.loop import build_filtergraph


def test_fit_recovers_period_within_one_millisecond_from_jittered_peaks() -> None:
    """A jittered click train at the recorded 0.48004 s family fits to 1 ms."""
    period = 0.48004
    phase = 0.37
    jitter = [0.004, -0.003, 0.002, -0.005, 0.001, 0.0, -0.002, 0.003] * 3
    times = [phase + beat * period + offset for beat, offset in enumerate(jitter)]

    grid = fit_beat_grid(times, beats_per_bar=4)

    assert grid.period_seconds == pytest.approx(period, abs=0.001)
    assert grid.phase_seconds == pytest.approx(phase, abs=0.02)


def test_fit_rejects_outlier_peaks_instead_of_following_them() -> None:
    """One stray onset between beats must not bend the fitted grid."""
    period = 0.48004
    phase = 0.37
    clean = [phase + beat * period for beat in range(16)]
    with_outlier = sorted([*clean, phase + 2.5 * period])

    grid = fit_beat_grid(with_outlier, beats_per_bar=4)

    assert grid.period_seconds == pytest.approx(period, abs=0.001)


def test_fit_doubles_a_subdivision_guess_back_to_the_beat() -> None:
    """Hat peaks on every half beat must not halve the fitted period."""
    period = 0.39474
    phase = 0.815
    times = [phase + step * period / 2 for step in range(48)]

    grid = fit_beat_grid(times, beats_per_bar=8)

    assert grid.period_seconds == pytest.approx(period, abs=0.001)


def test_fit_needs_at_least_four_peaks() -> None:
    """Too few onsets to fit a line is a clear error, not a guessed grid."""
    with pytest.raises(ValueError, match="at least 4"):
        fit_beat_grid([0.1, 0.6, 1.1], beats_per_bar=4)


def test_fit_rejects_a_constant_time_train() -> None:
    """A zero period (duplicate times) cannot become a beat grid."""
    with pytest.raises(ValueError, match="period"):
        fit_beat_grid([0.5, 0.5, 0.5, 0.5, 0.5], beats_per_bar=4)


def test_choose_bar_offset_puts_kick_on_one_and_snare_on_the_backbeat() -> None:
    """Kick on beats 2, 6, 10 and snare on 3, 5, 7, 9 means bar one is beat 2."""
    kick = [0.0, 0.0, 1.0, 0.2, 0.2, 0.2, 1.0, 0.2, 0.2, 0.2, 1.0, 0.2]
    snare = [0.0, 0.0, 0.1, 1.0, 0.0, 1.0, 0.1, 1.0, 0.0, 1.0, 0.1, 1.0]

    assert choose_bar_offset(kick, snare, beats_per_bar=4) == 2


def test_choose_bar_offset_reads_half_time_snares_in_eight_beat_bars() -> None:
    """Reel 06 pattern: kicks at 0, 3, 5 and snares at 2, 6 means bar one is 0."""
    kick = [0.98, 0.27, 0.07, 0.95, 0.27, 0.93, 0.27, 0.39] * 3
    snare = [0.21, 0.11, 0.98, 0.11, 0.16, 0.13, 0.91, 0.44] * 3

    assert choose_bar_offset(kick, snare, beats_per_bar=8) == 0


def test_choose_bar_offset_falls_back_to_kick_alone_without_snare() -> None:
    """With no snare band at all, the strongest periodic kick still marks one."""
    kick = [1.0, 0.1, 0.1, 0.1, 1.0, 0.1, 0.1, 0.1]

    assert choose_bar_offset(kick, [0.0] * 8, beats_per_bar=4) == 0


def test_snap_section_moves_start_to_the_next_bar_one() -> None:
    """A section starting mid-bar snaps forward to the next bar one."""
    period = 0.48004
    grid = fit_beat_grid(
        [0.37 + beat * period for beat in range(24)], beats_per_bar=4
    )
    # Bar ones sit at 0.37 + offset beats; force offset 2 via a snapped call
    # on a grid whose phase already sits on a bar one (offset 0).
    start_seconds, end_seconds = snap_section_to_bars(
        grid, bar_offset=0, section_start=0.37 + 1.3 * period, section_end=0.37 + 12 * period
    )

    assert start_seconds == pytest.approx(0.37 + 4 * period)
    assert end_seconds == pytest.approx(0.37 + 12 * period)


def test_snap_section_rejects_less_than_one_bar() -> None:
    """A section shorter than one bar cannot loop on a bar boundary."""
    period = 0.48004
    grid = fit_beat_grid(
        [0.37 + beat * period for beat in range(24)], beats_per_bar=4
    )

    with pytest.raises(ValueError, match="at least one whole bar"):
        snap_section_to_bars(
            grid,
            bar_offset=0,
            section_start=0.37 + 0.2 * period,
            section_end=0.37 + 3 * period,
        )


def test_plan_loop_stretches_whole_bars_to_the_target_duration() -> None:
    """The reel-06 stretch rule: whole bars, speed picks up the remainder."""
    period = 0.39474
    grid = fit_beat_grid(
        [0.815 + beat * period for beat in range(80)], beats_per_bar=8
    )
    # Reel 06 downbeats sit on beats 30 + 8n, so bar one is offset 6 of 8.
    plan = plan_loop(
        grid,
        bar_offset=6,
        section_start=0.815 + 30 * period,
        section_end=0.815 + 94 * period,
        duration_seconds=93.8,
        crossfade_seconds=0.010,
    )

    assert plan.bars == 30
    assert plan.speed == pytest.approx(30 * 8 * period / 93.8)
    assert plan.section_start_seconds == pytest.approx(0.815 + 30 * period)
    assert plan.section_end_seconds == pytest.approx(0.815 + 94 * period)
    assert plan.beat_period_seconds == pytest.approx(period / plan.speed)
    assert plan.loops >= 3


def test_plan_loop_without_a_duration_keeps_the_source_tempo() -> None:
    """No target duration means one unstretched pass over the snapped section."""
    period = 0.48004
    grid = fit_beat_grid(
        [0.37 + beat * period for beat in range(24)], beats_per_bar=4
    )

    plan = plan_loop(
        grid,
        bar_offset=0,
        section_start=0.37,
        section_end=0.37 + 8 * period,
        duration_seconds=None,
        crossfade_seconds=0.010,
    )

    assert plan.speed == 1.0
    assert plan.loops == 1
    assert plan.bars == 2


def test_filtergraph_loops_on_the_bar_boundary_with_a_crossfade() -> None:
    """The ffmpeg chain mirrors kit music.py: atempo, split, acrossfade, trim."""
    period = 0.39474
    grid = fit_beat_grid(
        [0.815 + beat * period for beat in range(80)], beats_per_bar=8
    )
    plan = plan_loop(
        grid,
        bar_offset=6,
        section_start=0.815 + 30 * period,
        section_end=0.815 + 94 * period,
        duration_seconds=93.8,
        crossfade_seconds=0.010,
    )

    graph = build_filtergraph(plan, duration_seconds=93.8)

    assert "atrim=" in graph
    assert "atempo=" in graph
    assert "acrossfade=d=0.010000" in graph
    assert graph.rstrip().endswith("[out]")
