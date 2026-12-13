"""Robust beat-grid fitting, bar-one choice and whole-bar loop planning.

This is the librosa-free replacement for the Studio kit's hand-measured
constants (task P6.02). The kit measured reel 06's track once with librosa
(robust line fit over librosa beats, residual under 21 ms: period 0.39474 s
at beat 0 = 0.815 s, downbeats on beats 30 + 8n) and froze the numbers in
``music.py``. The P6 plan texts name a 0.48004 s family for this track
(``plan/tasks/P6.md`` P6.02, ``plan/spec.md`` F-51); that value does not
match the kit measurement (0.39474 s = 151.998 BPM) or the `@real` fit
pinned in ``packages/nodes/test/music.real.test.ts``, so the measured
fit is the acceptance evidence and the plan texts await the lead's
correction. Here the same fit runs on detected onset peaks from any
track: a median-diff period guess seeds integer beat indices, then an
iteratively reweighted line fit (outliers dropped past a robust MAD gate)
refines period and phase. A tempo guess alone never sets the grid, so a
locally wrong tempo cannot drift the loop seams.

Onset times alone cannot tell a beat from its even subdivision (a
uniform half-beat hat train is indistinguishable from faster beats), so
the fit may return the subdivision period; the caller resolves the true
multiple from combined kick-plus-snare parity (`resolve_period_multiple`).

This module stays over the ~300-line guideline on purpose: the fit, the
bar-one scoring, snapping and loop planning are one pipeline sharing
`BeatGrid`/`LoopPlan`, and splitting them would pass those types back
and forth between modules for no reuse elsewhere.
"""

import math
from dataclasses import dataclass
from typing import Final

import numpy as np
from numpy.typing import NDArray

__all__ = [
    "MAX_BEAT_PERIOD_SECONDS",
    "MIN_BEAT_PERIOD_SECONDS",
    "BeatFitError",
    "BeatGrid",
    "LoopPlan",
    "SectionError",
    "choose_bar_offset",
    "fit_beat_grid",
    "plan_loop",
    "resolve_period_multiple",
    "snap_section_to_bars",
]

_MIN_PEAKS: Final = 4
_MAX_FIT_ROUNDS: Final = 6
_MIN_BEATS_FOR_PARITY: Final = 6
"""Fewest subdivision beats before parity may judge a multiple."""

_PARITY_WEAK_FRACTION: Final = 0.35
"""Other-parity combined-strength mean at most this fraction of the strong group's.

Measured on reel 06's true beats the weaker parity sits at 0.68 of the
stronger, so 0.35 keeps real trap beats undoubled while a subdivision
fit (hats mostly outside the kick and snare bands) leaves the other
group near silence. The strengths must be kick plus snare combined:
kick alone would double any ordinary 4/4 groove, where kicks sit on
beats 1 and 3 and snares answer on 2 and 4.
"""

_PARITY_STRONG_FRACTION: Final = 1.6
"""Strong-group combined mean at least this many times the overall mean."""

MIN_BEAT_PERIOD_SECONDS: Final = 0.30
"""Shortest beat period the fit may return (200 BPM).

Below this sits subdivision content (hat eighth-notes at half the beat
on reel 06 fitted 0.199 s before this bound), so a median-diff guess
under the bound is doubled until it lands on the beat level.
"""

MAX_BEAT_PERIOD_SECONDS: Final = 1.20
"""Longest beat period the fit may return (50 BPM)."""


class BeatFitError(ValueError):
    """No beat grid could be fitted to the onset peaks.

    A dedicated subclass (still a `ValueError` for existing callers) so
    the bridge handler maps fit failures to its no-grid finding by type
    instead of matching exception text.
    """


class SectionError(ValueError):
    """The picked section cannot be looped on bar boundaries.

    Covers a section with no whole bar after snapping, an over-long
    crossfade, and a section that runs past the end of the audio; the
    bridge handler maps it to its section finding by type.
    """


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
        crossfade_seconds: Seam length in finished-bed (post-stretch)
            seconds, on the beat; the render trims this many stretched
            seconds of tail, so the seam advance is the stretched
            section length exactly.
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
        BeatFitError: When fewer than four peaks survive the outlier gate.
    """
    keep = np.ones(len(times), dtype=bool)
    phase = float(times[0])
    period = 0.0
    for _round in range(_MAX_FIT_ROUNDS):
        if int(np.sum(keep)) < _MIN_PEAKS:
            msg = "beat fit needs at least 4 surviving onset peaks"
            raise BeatFitError(msg)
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
    the estimate is the smallest lag in the usable tempo range whose
    cluster holds near the most pairs, refined by the median diff in
    its window (local pairs, so endpoint jitter averages out). That
    smallest strong lag can be a subdivision of the true beat (for a
    true period of 0.66 s the half-beat lag 0.33 s is in range and holds
    the most pairs); onset times cannot separate the two, so the caller
    resolves the multiple from combined parity, never from this estimate
    alone.

    Only diffs up to the longest usable period can land in a lag window,
    so they are collected from a sliding neighbour window instead of
    the full pairwise matrix: the onset detector keeps peaks at least
    100 ms apart, which bounds each peak to about a dozen neighbours
    and keeps a ten-minute section's diffs at a few megabytes.

    Args:
        times: Sorted onset peak times in seconds.

    Returns:
        The estimated (possibly subdivision) beat period in seconds.

    Raises:
        BeatFitError: When no usable positive pair difference exists.
    """
    neighbour_diffs: list[NDArray[np.float64]] = []
    for index, start_time in enumerate(times):
        end_index = int(
            np.searchsorted(times, start_time + MAX_BEAT_PERIOD_SECONDS, side="right")
        )
        window_diffs = times[index + 1 : end_index] - start_time
        if window_diffs.size:
            neighbour_diffs.append(window_diffs[window_diffs > 1e-9])
    if not neighbour_diffs:
        msg = "beat fit period is zero: no positive onset spacing"
        raise BeatFitError(msg)
    differences = np.sort(np.concatenate(neighbour_diffs))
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
        raise BeatFitError(msg)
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


def _require_period_in_bounds(period: float) -> None:
    """Reject a fitted period outside the documented usable tempo window.

    The pair-difference estimate starts inside the window, but median
    recentring and the line fit can drift its slope out of it (a
    0.298 s train fits 0.298 s). Returning such a period silently
    would hand the caller a grid outside the range the parity and
    subdivision logic is tuned for, so it is a fit failure instead.
    A nanosecond of slack keeps an exactly-on-the-bound train from
    failing on float dust.

    Args:
        period: Fitted beat period in seconds.

    Raises:
        BeatFitError: When the period is not positive or lies outside
            the `MIN_BEAT_PERIOD_SECONDS` to
            `MAX_BEAT_PERIOD_SECONDS` window.
    """
    if period <= 0:
        msg = "beat fit period must be positive"
        raise BeatFitError(msg)
    if period < MIN_BEAT_PERIOD_SECONDS - 1e-9 or period > MAX_BEAT_PERIOD_SECONDS + 1e-9:
        msg = (
            f"beat fit period {period:.5f} s is outside the usable "
            f"{MIN_BEAT_PERIOD_SECONDS:.2f}-{MAX_BEAT_PERIOD_SECONDS:.2f} s range"
        )
        raise BeatFitError(msg)


def fit_beat_grid(onset_times: list[float], *, beats_per_bar: int) -> BeatGrid:
    """Robustly fit a beat grid (period and phase) to onset peak times.

    The period starts from pairwise peak differences (see
    _estimate_period), the phase from the best-scoring comb of
    peaks, and subdivision peaks are deduped away per beat index before
    the outlier-rejecting line fit. Indices are then reassigned from
    the fitted grid and the fit repeats, so the slope of the final fit,
    not any tempo guess, is the grid the loop seams land on. The result
    can still be a subdivision of the true beat when hats fill every
    half beat above the minimum-period bound; the caller resolves that
    multiple with combined parity (`resolve_period_multiple`).

    Args:
        onset_times: Detected onset peak times in seconds (any order).
        beats_per_bar: Beats per bar assumed for the grid.

    Returns:
        The fitted beat grid.

    Raises:
        BeatFitError: When fewer than four peaks are given, or the fitted
            period is not positive or falls outside the documented
            minimum/maximum beat period window.
    """
    if len(onset_times) < _MIN_PEAKS:
        msg = f"beat fit needs at least {_MIN_PEAKS} onset peaks, got {len(onset_times)}"
        raise BeatFitError(msg)
    times = np.sort(np.asarray(onset_times, dtype=np.float64))
    period_guess = _estimate_period(times)
    reference = _reference_peak(times, period_guess)
    kept_times, kept_indices = _dedupe_to_grid(times, reference, period_guess)
    if len(kept_times) < _MIN_PEAKS:
        msg = "beat fit period must be positive: no comb of peaks fits"
        raise BeatFitError(msg)
    phase, period = _robust_line_fit(kept_times, kept_indices)
    _require_period_in_bounds(period)
    refined_times, refined_indices = _dedupe_to_grid(times, phase, period)
    if len(refined_times) >= _MIN_PEAKS:
        phase, period = _robust_line_fit(refined_times, refined_indices)
    _require_period_in_bounds(period)
    return BeatGrid(
        period_seconds=period, phase_seconds=phase, beats_per_bar=beats_per_bar
    )


def resolve_period_multiple(
    combined_strengths: list[float] | NDArray[np.float64],
    *,
    base_period_seconds: float,
) -> tuple[int, int]:
    """Decide whether a fitted period is a subdivision of the true beat.

    Onset times alone cannot separate a beat from its halves or thirds
    when subdivision peaks fill every step, but kick and snare energy
    sit on true beats only: hats live mostly outside the under-120 Hz
    kick band and the 1.8-6 kHz snare band. So for each candidate
    multiple (2, then 3, within the usable tempo range) the subdivision
    beats are grouped by index modulo the multiple, and the multiple is
    accepted only when one group carries the combined kick-plus-snare
    strength decisively: its mean is at least
    `_PARITY_STRONG_FRACTION` times the overall mean while every other
    group together averages at most `_PARITY_WEAK_FRACTION` of it. The
    combined strengths matter: kick alone would double an ordinary
    4/4 groove (kicks on 1 and 3, snares answering on 2 and 4), and the
    thresholds are conservative so a true beat whose pattern is merely
    uneven (reel 06's trap pattern, weaker parity at 0.68 of the
    stronger) is never doubled into half-tempo bars.

    Args:
        combined_strengths: Per-beat kick-plus-snare strength on the
            fitted (possibly subdivision) grid, beat 0 first.
        base_period_seconds: The fitted period the strengths were
            measured on, in seconds.

    Returns:
        The accepted multiple and the beat-index offset (modulo the
        multiple) of the strong group; `(1, 0)` keeps the fitted period.
    """
    strengths = np.asarray(combined_strengths, dtype=np.float64)
    if strengths.size < _MIN_BEATS_FOR_PARITY:
        return (1, 0)
    overall_mean = float(np.mean(strengths))
    if overall_mean <= 0:
        return (1, 0)
    for multiple in (2, 3):
        if base_period_seconds * multiple > MAX_BEAT_PERIOD_SECONDS:
            continue
        group_means = [
            float(np.mean(strengths[offset::multiple])) for offset in range(multiple)
        ]
        strong_offset = int(np.argmax(group_means))
        strong_mean = group_means[strong_offset]
        other_values = strengths[
            np.arange(strengths.size) % multiple != strong_offset
        ]
        other_mean = float(np.mean(other_values)) if other_values.size else 0.0
        if (
            strong_mean >= _PARITY_STRONG_FRACTION * overall_mean
            and other_mean <= _PARITY_WEAK_FRACTION * strong_mean
        ):
            return (multiple, strong_offset)
    return (1, 0)


def choose_bar_offset(
    kick_strengths: list[float] | NDArray[np.float64],
    snare_strengths: list[float] | NDArray[np.float64],
    *,
    beats_per_bar: int,
) -> int:
    """Pick which beat index starts a bar from kick and snare strength.

    Each candidate offset scores twice the mean kick strength on its
    downbeats plus the mean snare strength on the backbeat positions.
    The backbeat positions depend on the meter. In 4/4 they are beats
    1 and 3 (zero-indexed positions 1 and 3). In a multi-bar span of 8
    or more beats that is a multiple of 4, the kit's half-time trap
    feel puts the snare on beat 2 of each 4-beat group instead (reel
    06: snare at bar positions 2 and 6 of its 8-beat bars, measured).
    Every other meter (2, 3, 5 to 7, 9 to 11, 13 to 15, and larger
    bars that are not multiples of four) keeps the 4/4 beats 2 and 4
    where the bar holds them: position 1 only in 2/4 and 3/4 (the
    waltz backbeat, never the downbeat itself), and positions 1 and 3
    from 5/4 up. With no snare energy the kick term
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
        # Other meters keep the 4/4 backbeat beats (positions 1 and 3)
        # where the bar holds them, so 2/4 and 3/4 credit beat 2 only
        # and never the downbeat as its own backbeat.
        backbeat_positions = {position for position in (1, 3) if position < beats_per_bar}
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
        SectionError: When the snapped section holds less than one whole bar.
    """
    bar_seconds = grid.beats_per_bar * grid.period_seconds
    first_bar_one = grid.phase_seconds + bar_offset * grid.period_seconds
    start_index = int(np.ceil((section_start - first_bar_one) / bar_seconds - 1e-9))
    end_index = int(np.floor((section_end - first_bar_one) / bar_seconds + 1e-9))
    snapped_start = first_bar_one + start_index * bar_seconds
    snapped_end = first_bar_one + end_index * bar_seconds
    if snapped_end - snapped_start < bar_seconds - 1e-9:
        msg = "section needs at least one whole bar after snapping to bar boundaries"
        raise SectionError(msg)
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
    short crossfades on the beat. Unlike the kit script, which used the
    same raw crossfade number before and after the stretch, the seam here
    is a finished-bed length: the render trims ``crossfade * speed``
    source seconds of tail so the stretched tail and the ``acrossfade``
    overlap agree at any speed and every loop starts exactly one
    stretched section after the previous one. Without a duration the
    plan is one unstretched pass over the snapped section.

    Args:
        grid: Fitted source beat grid.
        bar_offset: Beat index that begins a bar.
        section_start: Picked section start in source seconds.
        section_end: Picked section end in source seconds.
        duration_seconds: Target bed length, or None for one pass.
        crossfade_seconds: Seam length in finished-bed seconds.

    Returns:
        The loop plan for the ffmpeg chain.

    Raises:
        SectionError: When the snapped section is under one bar, or the
            crossfade is not shorter than the stretched section, or the
            duration or derived speed is not a finite positive number.
    """
    snapped_start, snapped_end = snap_section_to_bars(
        grid,
        bar_offset=bar_offset,
        section_start=section_start,
        section_end=section_end,
    )
    section_seconds = snapped_end - snapped_start
    source_bar_seconds = grid.beats_per_bar * grid.period_seconds
    # A non-finite duration would overflow the whole-bar rounding or
    # derive a NaN/infinite speed for ffmpeg, surfacing far from the
    # bad input; refuse it here with the other section errors. The
    # crossfade gets the same guard because NaN comparisons are all
    # false, so the length check below would wave it through.
    if duration_seconds is not None and (
        not math.isfinite(duration_seconds) or duration_seconds <= 0
    ):
        msg = "duration must be a finite positive number of seconds"
        raise SectionError(msg)
    if not math.isfinite(crossfade_seconds) or crossfade_seconds <= 0:
        msg = "crossfade must be a finite positive number of seconds"
        raise SectionError(msg)
    if duration_seconds is None:
        bars = max(1, round(section_seconds / source_bar_seconds))
        speed = 1.0
    else:
        bars = max(1, round(duration_seconds / source_bar_seconds))
        speed = (bars * source_bar_seconds) / duration_seconds
    if not math.isfinite(speed) or speed <= 0:
        msg = "loop speed must be a finite positive number"
        raise SectionError(msg)
    # The crossfade length is measured in the finished bed, so the
    # section it must fit inside is the stretched one: the render
    # trims crossfade * speed source seconds of tail, which the
    # atempo turns back into exactly the crossfade. Comparing against
    # the source section would let a long seam overlap a whole
    # stretched section when speed > 1.
    stretched_section = section_seconds / speed
    if crossfade_seconds >= stretched_section:
        msg = "crossfade must be shorter than the stretched section"
        raise SectionError(msg)
    if duration_seconds is None:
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
    # Each seam overlaps exactly the stretched tail, so one loop copy
    # advances the bed by the stretched section length. The extra
    # copy past the target guarantees the chained copies cover the
    # final trim point however the division falls.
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
