"""Tests for the robust beat-grid fit, bar-one choice and loop plan (P6.02)."""

import math

import pytest
from music.grid import (
    LoopPlan,
    choose_bar_offset,
    fit_beat_grid,
    plan_loop,
    resolve_period_multiple,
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


def test_fit_plus_kick_parity_recovers_a_point_six_six_second_beat() -> None:
    """Half-beat hat peaks at a 0.66 s beat resolve back to the true beat.

    Onset times alone see a uniform 0.33 s train, so the fit returns the
    subdivision candidate; combined kick-plus-snare strengths (strong
    only on true beats) are what prove the beat is the double.
    """
    period = 0.66
    phase = 0.3
    times = [phase + step * period / 2 for step in range(48)]

    grid = fit_beat_grid(times, beats_per_bar=4)
    combined_strengths = [1.0 if step % 2 == 0 else 0.05 for step in range(48)]
    multiple, group_offset = resolve_period_multiple(
        combined_strengths, base_period_seconds=grid.period_seconds
    )

    assert grid.period_seconds == pytest.approx(period / 2, abs=0.001)
    assert multiple == 2
    assert group_offset == 0
    assert grid.period_seconds * multiple == pytest.approx(period, abs=0.001)


def test_resolve_period_multiple_reads_the_strong_parity_group() -> None:
    """Strength on the odd subdivision beats means the true beat starts there."""
    combined_strengths = [0.05, 1.0] * 12

    assert resolve_period_multiple(
        combined_strengths, base_period_seconds=0.33
    ) == (2, 1)


def test_resolve_period_multiple_triples_a_third_level_subdivision() -> None:
    """Strength every third subdivision beat means the true beat is the triple."""
    combined_strengths = [1.0 if step % 3 == 0 else 0.04 for step in range(36)]

    assert resolve_period_multiple(
        combined_strengths, base_period_seconds=0.22
    ) == (3, 0)


def test_resolve_period_multiple_keeps_an_evenly_strong_beat() -> None:
    """Strength on every fitted beat must not double into half-tempo bars.

    The pattern is the reel 06 trap pattern measured on the fitted grid:
    even and odd beats both carry strength, so neither parity dominates.
    Combined strengths are what keep an ordinary 4/4 groove (kicks on
    beats 1 and 3, snares on 2 and 4) from doubling on kick parity alone.
    """
    combined_strengths = [0.21, 0.07, 0.95, 0.21, 0.94, 0.21, 0.32, 0.98] * 3

    assert resolve_period_multiple(
        combined_strengths, base_period_seconds=0.39474
    ) == (1, 0)


def test_fit_needs_at_least_four_peaks() -> None:
    """Too few onsets to fit a line is a clear error, not a guessed grid."""
    with pytest.raises(ValueError, match="at least 4"):
        fit_beat_grid([0.1, 0.6, 1.1], beats_per_bar=4)


def test_fit_rejects_a_constant_time_train() -> None:
    """A zero period (duplicate times) cannot become a beat grid."""
    with pytest.raises(ValueError, match="period"):
        fit_beat_grid([0.5, 0.5, 0.5, 0.5, 0.5], beats_per_bar=4)


def test_fit_rejects_a_period_below_the_documented_minimum() -> None:
    """A 0.298 s train sits under the 0.30 s floor and must not fit silently.

    The pair-difference estimate can land just under the minimum when
    the median local diff drifts there; the fitted period leaving the
    documented 0.30-1.20 s window is a fit failure, not a usable grid.
    """
    times = [0.37 + beat * 0.298 for beat in range(24)]

    with pytest.raises(ValueError, match="outside"):
        fit_beat_grid(times, beats_per_bar=4)


def test_fit_rejects_a_period_above_the_documented_maximum() -> None:
    """A train whose spacing drifts past 1.20 s must not fit silently.

    Local spacings start inside the window so pairs exist for the
    estimate, but the global slope lands above the documented maximum.
    """
    times: list[float] = []
    moment = 0.37
    for beat in range(24):
        times.append(moment)
        moment += 1.195 + 0.001 * beat

    with pytest.raises(ValueError, match="outside"):
        fit_beat_grid(times, beats_per_bar=4)


def test_fit_accepts_periods_on_the_documented_bounds() -> None:
    """Trains exactly on the 0.30 s and 1.20 s bounds still fit."""
    for period in (0.30, 1.20):
        grid = fit_beat_grid(
            [0.37 + beat * period for beat in range(24)], beats_per_bar=4
        )
        assert grid.period_seconds == pytest.approx(period, abs=0.001)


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


def test_choose_bar_offset_never_treats_the_downbeat_as_backbeat_in_three() -> None:
    """3/4 backbeat is beat 2 only: snares on beats 0, 3, 6 put bar one at 2.

    Kicks are uniform so only the snare term can decide. The old
    fallback ``{0, 2}`` credited the downbeat itself as a backbeat and
    picked offset 0; the intended 3/4 backbeat ``{1}`` picks 2.
    """
    kick = [1.0] * 12
    snare = [1.0, 0.0, 0.0] * 4

    assert choose_bar_offset(kick, snare, beats_per_bar=3) == 2


def test_choose_bar_offset_never_treats_the_downbeat_as_backbeat_in_two() -> None:
    """2/4 backbeat is beat 2 only: snares on beats 0, 2, 4 put bar one at 1.

    Kicks are uniform so only the snare term can decide. The old
    fallback ``{0, 1}`` credited every position (including the
    downbeat) as a backbeat, tying all offsets and picking 0; the
    intended 2/4 backbeat ``{1}`` picks 1.
    """
    kick = [1.0] * 12
    snare = [1.0, 0.0] * 6

    assert choose_bar_offset(kick, snare, beats_per_bar=2) == 1


def test_choose_bar_offset_reads_backbeats_two_and_four_in_six() -> None:
    """6/4 backbeat is beats 2 and 4 (positions 1 and 3), as in 4/4.

    Kicks are uniform so only the snare term can decide: snares on
    positions 1 and 3 of bars starting at beat 4 must pick offset 4,
    where the old fallback ``{2, 5}`` credited the wrong positions.
    """
    snare = [0.0] * 18
    for beat in range(18):
        if (beat - 4) % 6 in (1, 3):
            snare[beat] = 1.0

    assert choose_bar_offset([1.0] * 18, snare, beats_per_bar=6) == 4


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


def test_plan_loop_rejects_a_crossfade_longer_than_the_stretched_section() -> None:
    """The seam length is a bed-time length, so the stretched section bounds it.

    A 1.7 s crossfade fits inside the 1.92016 s source bar but not
    inside that bar stretched by the speed the target duration picks
    (a 2.51-bar target rounds to 3 bars, speed about 1.195, stretched
    section about 1.61 s), so planning it would overlap past a seam.
    """
    period = 0.48004
    grid = fit_beat_grid(
        [0.37 + beat * period for beat in range(24)], beats_per_bar=4
    )

    with pytest.raises(ValueError, match="crossfade"):
        plan_loop(
            grid,
            bar_offset=0,
            section_start=0.37,
            section_end=0.37 + 4 * period,
            duration_seconds=2.51 * 4 * period,
            crossfade_seconds=1.7,
        )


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

    graph = build_filtergraph(plan)

    assert "atrim=" in graph
    assert "atempo=" in graph
    assert "acrossfade=d=0.010000" in graph
    assert graph.rstrip().endswith("[out]")
    # The trimmed tail is the bed-time crossfade scaled back into
    # source seconds, so the stretched tail matches the seam overlap
    # at this speed (about 1.01) instead of drifting per loop.
    expected_trim_end = plan.section_end_seconds + plan.crossfade_seconds * plan.speed
    assert f"atrim={plan.section_start_seconds:.5f}:{expected_trim_end:.5f}" in graph
    # The plan carries the target length the trim uses.
    assert f"atrim=0:{93.8:.5f}" in graph


def test_plan_loop_rejects_a_non_finite_or_non_positive_duration() -> None:
    """An infinite, NaN or non-positive target cannot yield a real speed.

    The speed is derived from the whole-bar total over the duration, so a
    non-finite duration would otherwise surface as an overflow or a NaN
    speed handed to ffmpeg, instead of the section error every other
    unplannable section raises.
    """
    period = 0.48004
    grid = fit_beat_grid(
        [0.37 + beat * period for beat in range(24)], beats_per_bar=4
    )

    for duration in (math.inf, math.nan, 0.0, -1.0):
        with pytest.raises(ValueError, match="duration"):
            plan_loop(
                grid,
                bar_offset=0,
                section_start=0.37,
                section_end=0.37 + 4 * period,
                duration_seconds=duration,
                crossfade_seconds=0.010,
            )


def test_filtergraph_chains_atempo_stages_outside_the_portable_range() -> None:
    """Speeds 4 and 0.25 render as chained atempo stages, exactly.

    The portable atempo range every ffmpeg build accepts is 0.5 to 2 (the
    media package's ``atempo()`` helper in
    ``packages/media/src/filters/audio.ts`` documents and chains the same
    way), so a single ``atempo=4`` or ``atempo=0.25`` fails rendering on
    builds with the narrow range and the failure reads as a decode error.
    Both graphs are pinned byte for byte, crossfade tail included.
    """
    period = 0.48004
    section_start = 0.37
    section_end = section_start + 4 * period
    fast = LoopPlan(
        section_start_seconds=section_start,
        section_end_seconds=section_end,
        bars=1,
        speed=4.0,
        loops=2,
        crossfade_seconds=0.01,
        duration_seconds=4 * period / 4,
        beat_period_seconds=period / 4,
        bar_period_seconds=4 * period / 4,
    )
    slow = LoopPlan(
        section_start_seconds=section_start,
        section_end_seconds=section_end,
        bars=1,
        speed=0.25,
        loops=1,
        crossfade_seconds=0.01,
        duration_seconds=None,
        beat_period_seconds=period / 0.25,
        bar_period_seconds=4 * period / 0.25,
    )

    assert build_filtergraph(fast) == (
        "[0:a]atrim=0.37000:2.33016,asetpts=PTS-STARTPTS,aresample=48000,"
        "aformat=channel_layouts=stereo,atempo=2.000000,atempo=2.000000,"
        "asplit=2[s0][s1];"
        "[s0][s1]acrossfade=d=0.010000:c1=tri:c2=tri[c1];"
        "[c1]atrim=0:0.48004,afade=t=out:st=0.47604:d=0.00400[out]"
    )
    assert build_filtergraph(slow) == (
        "[0:a]atrim=0.37000:2.29266,asetpts=PTS-STARTPTS,aresample=48000,"
        "aformat=channel_layouts=stereo,atempo=0.500000,atempo=0.500000[s0];"
        "[s0]atrim=0:7.68064,afade=t=out:st=7.67664:d=0.00400[out]"
    )


def test_filtergraph_rejects_a_non_finite_speed() -> None:
    """A NaN or infinite speed is refused, never formatted into the graph."""
    for speed in (math.inf, math.nan, 0.0, -2.0):
        plan = LoopPlan(
            section_start_seconds=0.37,
            section_end_seconds=0.37 + 4 * 0.48004,
            bars=1,
            speed=speed,
            loops=1,
            crossfade_seconds=0.01,
            duration_seconds=None,
            beat_period_seconds=0.48004,
            bar_period_seconds=4 * 0.48004,
        )

        with pytest.raises(ValueError, match="speed"):
            build_filtergraph(plan)
