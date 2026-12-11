"""Robust beat-grid fitting, bar-one choice and whole-bar loop planning.

This is the librosa-free replacement for the Studio kit's hand-measured
constants (task P6.02). The kit measured reel 06's track once with librosa
(robust line fit over librosa beats, residual under 21 ms: period 0.39474 s
at beat 0 = 0.815 s, downbeats on beats 30 + 8n) and froze the numbers in
``music.py``. Here the same fit runs on detected onset peaks from any
track: a median-diff period guess seeds integer beat indices, then an
iteratively reweighted line fit (outliers dropped past a robust MAD gate)
refines period and phase. A tempo guess alone never sets the grid, so a
locally wrong tempo cannot drift the loop seams.
"""

from dataclasses import dataclass
from typing import Final

import numpy as np
from numpy.typing import NDArray

__all__ = [
    "MAX_BEAT_PERIOD_SECONDS",
    "MIN_BEAT_PERIOD_SECONDS",
    "BeatGrid",
    "LoopPlan",
    "choose_bar_offset",
    "fit_beat_grid",
    "plan_loop",
    "snap_section_to_bars",
]

_MIN_PEAKS: Final = 4
_MAX_FIT_ROUNDS: Final = 6

MIN_BEAT_PERIOD_SECONDS: Final = 0.30
"""Shortest beat period the fit may return (200 BPM).

Below this sits subdivision content (hat eighth-notes at half the beat
on reel 06 fitted 0.199 s before this bound), so a median-diff guess
under the bound is doubled until it lands on the beat level.
"""

MAX_BEAT_PERIOD_SECONDS: Final = 1.20
"""Longest beat period the fit may return (50 BPM)."""


@dataclass(frozen=True)
class BeatGrid:
    """A fitted beat grid over one music section.

    Attributes:
        period_seconds: Seconds between consecutive beats.
        phase_seconds: Source time of beat index 0 (near the first peak).
        beats_per_bar: Beats in one bar for this track (4, or 8 for the
            half-time trap bars of reel 06).
    """

    period_seconds: float
    phase_seconds: float
    beats_per_bar: int


@dataclass(frozen=True)
class LoopPlan:
    """How to loop one snapped section into a bed of whole bars.

    Attributes:
        section_start_seconds: Snapped source start (a bar one).
        section_end_seconds: Snapped source end (the next bar boundary).
        bars: Whole bars stretched into the target duration.
        speed: ``atempo`` factor applied to the section (1 keeps tempo).
        loops: Section repetitions chained with crossfades.
        crossfade_seconds: Crossfade at each loop seam, on the beat.
        duration_seconds: Target bed length, or None for one source pass.
        beat_period_seconds: Beat period after the stretch.
        bar_period_seconds: Bar period after the stretch.
    """

    section_start_seconds: float
    section_end_seconds: float
    bars: int
    speed: float
    loops: int
    crossfade_seconds: float
    duration_seconds: float | None
    beat_period_seconds: float
    bar_period_seconds: float


def _robust_line_fit(
    times: NDArray[np.float64], indices: NDArray[np.int64]
) -> tuple[float, float]:
    """Fit ``time = phase + period * index`` rejecting outlier peaks.

    Args:
        times: Detected onset peak times in seconds.
        indices: Integer beat index assigned to each peak.

    Returns:
        The fitted (phase, period) pair in seconds.

    Raises:
        ValueError: When fewer than four peaks survive the outlier gate.
    """
    keep = np.ones(len(times), dtype=bool)
    phase = float(times[0])
    period = 0.0
    for _round in range(_MAX_FIT_ROUNDS):
        if int(np.sum(keep)) < _MIN_PEAKS:
            msg = "beat fit needs at least 4 surviving onset peaks"
            raise ValueError(msg)
        design = np.column_stack([np.ones(int(np.sum(keep))), indices[keep].astype(np.float64)])
        solution, *_rest = np.linalg.lstsq(design, times[keep], rcond=None)
        phase, period = float(solution[0]), float(solution[1])
        residuals = times - (phase + period * indices)
        kept_residuals = residuals[keep]
        scale = 1.4826 * float(np.median(np.abs(kept_residuals - np.median(kept_residuals))))
        # 40 ms is the gate the kit fit implies (residuals under 21 ms on a
        # clean track); the MAD term loosens it only on genuinely noisy
        # detections, never below two STFT hops at the analysis rate. The
        # quarter-period cap (when the period is known) always rejects
        # half-beat subdivision peaks, whose residuals sit at half a beat.
        gate = max(0.04, 4.0 * scale)
        if period > 0:
            gate = min(gate, max(0.04, 0.25 * period))
        new_keep = np.abs(residuals) <= gate
        if int(np.sum(new_keep)) < _MIN_PEAKS:
            break
        if np.array_equal(new_keep, keep):
            break
        keep = new_keep
    return phase, period


def _estimate_period(times: NDArray[np.float64]) -> float:
    """Estimate the beat period from pairwise peak differences.

    Hats subdivide the beat, so successive diffs land at half the beat
    period on real tracks. Pairwise diffs up to the longest usable
    period instead form clusters at every multiple of the subdivision;
    the beat period is the smallest lag in the usable tempo range whose
    cluster holds near the most pairs, refined by the median diff in
    its window (local pairs, so endpoint jitter averages out).

    Args:
        times: Sorted onset peak times in seconds.

    Returns:
        The estimated beat period in seconds.

    Raises:
        ValueError: When no usable positive pair difference exists.
    """
    differences = (times[None, :] - times[:, None]).ravel()
    differences = np.sort(
        differences[
            (differences > 1e-9) & (differences <= MAX_BEAT_PERIOD_SECONDS)
        ]
    )
    if len(differences) == 0:
        msg = "beat fit period is zero: no positive onset spacing"
        raise ValueError(msg)
    lags = np.arange(MIN_BEAT_PERIOD_SECONDS, MAX_BEAT_PERIOD_SECONDS, 0.002)
    half_window = 0.015
    counts = np.array(
        [
            int(
                np.searchsorted(differences, lag + half_window)
                - np.searchsorted(differences, lag - half_window)
            )
            for lag in lags
        ]
    )
    top = int(np.max(counts)) if len(counts) else 0
    if top == 0:
        msg = "beat fit period is zero: no onset pair sits in the beat range"
        raise ValueError(msg)
    chosen = float(lags[int(np.argmax(counts >= 0.92 * top))])
    # Recentre twice on the median local diff: the first pick can sit at
    # the edge of its cluster, and local diffs carry no span drift.
    for _round in range(2):
        nearby = differences[(differences >= chosen - 0.02) & (differences <= chosen + 0.02)]
        if len(nearby):
            chosen = float(np.median(nearby))
    return chosen


def _reference_peak(times: NDArray[np.float64], period: float) -> float:
    """Find the peak whose comb phase gathers the most other peaks.

    Args:
        times: Sorted onset peak times in seconds.
        period: Estimated beat period in seconds.

    Returns:
        An actual peak time on the best-scoring comb phase.
    """
    phases = np.mod(times, period)
    best_count = -1
    best_reference = float(times[0])
    window = 0.30 * period
    for candidate in times:
        distance = np.abs(phases - float(np.mod(candidate, period)))
        distance = np.minimum(distance, period - distance)
        count = int(np.sum(distance <= window / 2))
        if count > best_count:
            best_count = count
            best_reference = float(candidate)
    return best_reference


def _dedupe_to_grid(
    times: NDArray[np.float64], phase: float, period: float
) -> tuple[NDArray[np.float64], NDArray[np.int64]]:
    """Keep one peak per beat index: the closest to the predicted beat.

    Subdivision peaks share an index with a true beat peak and would
    bias a least-squares slope if both were kept, so only the nearest
    peak to the predicted position survives each index.

    Args:
        times: Sorted onset peak times in seconds.
        phase: Predicted time of beat index 0.
        period: Predicted beat period.

    Returns:
        The kept peak times and their beat indices, index-sorted.
    """
    indices = np.rint((times - phase) / period).astype(np.int64)
    predicted = phase + indices * period
    best: dict[int, tuple[float, float]] = {}
    for time_value, index_value, predicted_value in zip(times, indices, predicted, strict=True):
        key = int(index_value)
        distance = abs(float(time_value) - float(predicted_value))
        current = best.get(key)
        if current is None or distance < current[0]:
            best[key] = (distance, float(time_value))
    ordered = sorted(best.items())
    kept_times = np.array([entry[1][1] for entry in ordered], dtype=np.float64)
    kept_indices = np.array([entry[0] for entry in ordered], dtype=np.int64)
    return kept_times, kept_indices


def fit_beat_grid(onset_times: list[float], *, beats_per_bar: int) -> BeatGrid:
    """Robustly fit a beat grid (period and phase) to onset peak times.

    The period starts from pairwise peak differences (see
    _estimate_period), the phase from the best-scoring comb of
    peaks, and subdivision peaks are deduped away per beat index before
    the outlier-rejecting line fit. Indices are then reassigned from
    the fitted grid and the fit repeats, so the slope of the final fit,
    not any tempo guess, is the grid the loop seams land on.

    Args:
        onset_times: Detected onset peak times in seconds (any order).
        beats_per_bar: Beats per bar assumed for the grid.

    Returns:
        The fitted beat grid.

    Raises:
        ValueError: When fewer than four peaks are given, or the fitted
            period is not a usable positive beat period.
    """
    if len(onset_times) < _MIN_PEAKS:
        msg = f"beat fit needs at least {_MIN_PEAKS} onset peaks, got {len(onset_times)}"
        raise ValueError(msg)
    times = np.sort(np.asarray(onset_times, dtype=np.float64))
    period_guess = _estimate_period(times)
    reference = _reference_peak(times, period_guess)
    kept_times, kept_indices = _dedupe_to_grid(times, reference, period_guess)
    if len(kept_times) < _MIN_PEAKS:
        msg = "beat fit period must be positive: no comb of peaks fits"
        raise ValueError(msg)
    phase, period = _robust_line_fit(kept_times, kept_indices)
    if period <= 0:
        msg = "beat fit period must be positive"
        raise ValueError(msg)
    refined_times, refined_indices = _dedupe_to_grid(times, phase, period)
    if len(refined_times) >= _MIN_PEAKS:
        phase, period = _robust_line_fit(refined_times, refined_indices)
    if period <= 0:
        msg = "beat fit period must be positive"
        raise ValueError(msg)
    return BeatGrid(
        period_seconds=period, phase_seconds=phase, beats_per_bar=beats_per_bar
    )


def choose_bar_offset(
    kick_strengths: list[float] | NDArray[np.float64],
    snare_strengths: list[float] | NDArray[np.float64],
    *,
    beats_per_bar: int,
) -> int:
    """Pick which beat index starts a bar from kick and snare strength.

    Each candidate offset scores twice the mean kick strength on its
    downbeats plus the mean snare strength on the backbeat positions.
    In 4/4 the backbeat is beats 1 and 3; in a multi-bar span of 8 or
    more beats the kit's half-time trap feel puts the snare on beat 2
    of each 4-beat group (reel 06: snare at bar positions 2 and 6 of
    its 8-beat bars, measured). With no snare energy the kick term
    alone marks bar one, which is how a kick-only section still loops
    on its downbeat.

    Args:
        kick_strengths: Per-beat kick strength, beat 0 first.
        snare_strengths: Per-beat snare strength, same order and length.
        beats_per_bar: Beats in one bar.

    Returns:
        The beat index (0 to ``beats_per_bar - 1``) that begins a bar.
    """
    kick = np.asarray(kick_strengths, dtype=np.float64)
    snare = np.asarray(snare_strengths, dtype=np.float64)
    if kick.size == 0:
        return 0
    kick_peak = float(np.max(kick))
    snare_peak = float(np.max(snare)) if snare.size else 0.0
    kick_norm = kick / kick_peak if kick_peak > 0 else kick
    snare_norm = snare / snare_peak if snare_peak > 0 else snare
    if beats_per_bar == 4:
        backbeat_positions = {1, 3}
    elif beats_per_bar >= 8 and beats_per_bar % 4 == 0:
        backbeat_positions = {position for position in range(2, beats_per_bar, 4)}
    else:
        backbeat_positions = {beats_per_bar // 2 - 1, beats_per_bar - 1}
    best_offset = 0
    best_score = -1.0
    for offset in range(beats_per_bar):
        downbeats = kick_norm[offset::beats_per_bar]
        kick_score = float(np.mean(downbeats)) if downbeats.size else 0.0
        snare_positions = [
            beat
            for beat in range(offset, len(snare_norm))
            if (beat - offset) % beats_per_bar in backbeat_positions
        ]
        snare_score = (
            float(np.mean(snare_norm[snare_positions])) if snare_positions else 0.0
        )
        score = 2.0 * kick_score + snare_score
        if score > best_score:
            best_score = score
            best_offset = offset
    return best_offset


def snap_section_to_bars(
    grid: BeatGrid,
    *,
    bar_offset: int,
    section_start: float,
    section_end: float,
) -> tuple[float, float]:
    """Snap a picked section outward-in to whole bars on bar boundaries.

    The start moves forward to the next bar one and the end back to the
    last bar boundary inside the section, so a loop of the snapped
    section crosses its seam exactly on a downbeat.

    Args:
        grid: Fitted source beat grid.
        bar_offset: Beat index that begins a bar (see `choose_bar_offset`).
        section_start: Picked section start in source seconds.
        section_end: Picked section end in source seconds.

    Returns:
        The snapped (start, end) pair in source seconds.

    Raises:
        ValueError: When the snapped section holds less than one whole bar.
    """
    bar_seconds = grid.beats_per_bar * grid.period_seconds
    first_bar_one = grid.phase_seconds + bar_offset * grid.period_seconds
    start_index = int(np.ceil((section_start - first_bar_one) / bar_seconds - 1e-9))
    end_index = int(np.floor((section_end - first_bar_one) / bar_seconds + 1e-9))
    snapped_start = first_bar_one + start_index * bar_seconds
    snapped_end = first_bar_one + end_index * bar_seconds
    if snapped_end - snapped_start < bar_seconds - 1e-9:
        msg = "section needs at least one whole bar after snapping to bar boundaries"
        raise ValueError(msg)
    return snapped_start, snapped_end


def plan_loop(
    grid: BeatGrid,
    *,
    bar_offset: int,
    section_start: float,
    section_end: float,
    duration_seconds: float | None,
    crossfade_seconds: float,
) -> LoopPlan:
    """Plan whole-bar looping of a section to an optional target duration.

    Mirrors kit ``music.py``: with a target duration the bed holds a whole
    number of bars (the section is tempo-stretched by ``speed`` so bar 1
    starts at 0 and the last bar ends on the last sample), chained with
    short crossfades on the beat. Without a duration the plan is one
    unstretched pass over the snapped section.

    Args:
        grid: Fitted source beat grid.
        bar_offset: Beat index that begins a bar.
        section_start: Picked section start in source seconds.
        section_end: Picked section end in source seconds.
        duration_seconds: Target bed length, or None for one pass.
        crossfade_seconds: Seam crossfade length in seconds.

    Returns:
        The loop plan for the ffmpeg chain.

    Raises:
        ValueError: When the snapped section is under one bar, or the
            crossfade is not shorter than the snapped section.
    """
    snapped_start, snapped_end = snap_section_to_bars(
        grid,
        bar_offset=bar_offset,
        section_start=section_start,
        section_end=section_end,
    )
    section_seconds = snapped_end - snapped_start
    if crossfade_seconds >= section_seconds:
        msg = "crossfade must be shorter than the snapped section"
        raise ValueError(msg)
    source_bar_seconds = grid.beats_per_bar * grid.period_seconds
    if duration_seconds is None:
        bars = max(1, round(section_seconds / source_bar_seconds))
        return LoopPlan(
            section_start_seconds=snapped_start,
            section_end_seconds=snapped_end,
            bars=bars,
            speed=1.0,
            loops=1,
            crossfade_seconds=crossfade_seconds,
            duration_seconds=None,
            beat_period_seconds=grid.period_seconds,
            bar_period_seconds=source_bar_seconds,
        )
    bars = max(1, round(duration_seconds / source_bar_seconds))
    speed = (bars * source_bar_seconds) / duration_seconds
    stretched_section = section_seconds / speed
    loops = int(duration_seconds // stretched_section) + 1
    return LoopPlan(
        section_start_seconds=snapped_start,
        section_end_seconds=snapped_end,
        bars=bars,
        speed=speed,
        loops=loops,
        crossfade_seconds=crossfade_seconds,
        duration_seconds=duration_seconds,
        beat_period_seconds=grid.period_seconds / speed,
        bar_period_seconds=source_bar_seconds / speed,
    )
