"""The music bridge tool: one ``build`` operation (task P6.02).

Run as ``python -m music.cutroom_node build``, it reads one request on
stdin (architecture.md section 6), decodes the ``audio`` input section,
fits a robust beat grid, chooses bar one from kick and snare strength,
loops whole bars with crossfades on the beat into ``bed.wav``, measures
under-120 Hz kick hits on the finished bed and writes
``music-hits.json``, then answers with the single JSON response.

Finding codes (all registered in the core registry): ``CR-E2110`` for a
missing audio input, ``CR-E2121`` when no beat grid fits, ``CR-E2122``
for a section that cannot loop on whole bars (too short, an over-long
crossfade, or running past the end of the file) and ``CR-E2123`` for an
undecodable input or failed render. The handler maps typed stage errors
to these codes; it never matches exception text.

This module stays over the ~300-line guideline on purpose: like every
sibling bridge tool it holds the request model, the analysis glue and
the one dispatch handler in its single entry module, which the bridge
runner loads by operation name.
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path
from typing import Final, Self

import numpy as np
from numpy.typing import NDArray
from pydantic import BaseModel, ConfigDict, Field, model_validator

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from music.analysis import (
    ANALYSIS_SAMPLE_RATE,
    decode_mono,
    onset_peak_times,
    probe_duration_seconds,
)
from music.grid import (
    BeatFitError,
    BeatGrid,
    LoopPlan,
    SectionError,
    choose_bar_offset,
    fit_beat_grid,
    plan_loop,
    resolve_period_multiple,
)
from music.kicks import beat_strengths, kick_strengths
from music.loop import render_bed

__all__ = [
    "DECODE_CODE",
    "MISSING_INPUT_CODE",
    "NO_GRID_CODE",
    "SECTION_CODE",
    "TOOL_VERSION",
    "BuildRequest",
    "BuildResponse",
    "build_handler",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Music tool version reported in every bridge response."""

MISSING_INPUT_CODE: Final = "CR-E2110"
"""Finding code for a request without the declared ``audio`` input."""

NO_GRID_CODE: Final = "CR-E2121"
"""Finding code when no beat grid fits the section."""

SECTION_CODE: Final = "CR-E2122"
"""Finding code for a section that holds no whole bar to loop."""

DECODE_CODE: Final = "CR-E2123"
"""Finding code for an undecodable input or failed render."""

_SECTION_LENGTH_TOLERANCE_SECONDS: Final = 0.1
"""Slack when comparing decoded length with the picked section.

ffmpeg trims on packet boundaries (an mp3 frame is about 26 ms), so a
section that ends exactly at EOF can decode a few tens of milliseconds
short; anything beyond this slack is a section past the file's end.
"""

_DECODED_END_SLACK_SECONDS: Final = 0.005
"""Slack when capping the picked section end at the decoded end.

The decoded span can land a few milliseconds short of a picked bar
boundary (sample quantization at the analysis rate, codec priming), so
a boundary within this slack past the decoded end still snaps to its
bar; a boundary further past the decoded audio (a picked end beyond
EOF inside the tolerance above) snaps back to the last bar the decoded
audio really holds instead of rendering a truncated one.
"""

DEFAULT_CROSSFADE_SECONDS: Final = 0.01
"""Loop-seam crossfade in seconds (kit music.py: 10 ms on the beat)."""

DEFAULT_KICK_THRESHOLD: Final = 0.3
"""Kick strength above which a beat is a hit (kit music_hits.py: 0.3)."""

DEFAULT_FPS: Final = 30.0
"""Frame rate for hit frames when the caller does not pin one."""


class BuildRequest(BaseModel):
    """Params for the build operation.

    Attributes:
        section_start_seconds: Picked section start in source seconds.
            Serialized on the wire as ``sectionStartSeconds``.
        section_end_seconds: Picked section end in source seconds, or
            None to the end of the file. Wire: ``sectionEndSeconds``.
        duration_seconds: Target bed length in seconds; the bed holds a
            whole number of bars stretched to this length. None keeps
            one unstretched pass. Wire: ``durationSeconds``.
        beats_per_bar: Beats per bar (8 for half-time trap bars).
            Wire: ``beatsPerBar``.
        crossfade_seconds: Loop-seam crossfade in finished-bed seconds.
            Wire: ``crossfadeSeconds``.
        kick_threshold: Relative kick strength that counts as a hit.
            Wire: ``kickThreshold``.
        fps: Frame rate used to stamp hit frames in music-hits.json.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    section_start_seconds: float = Field(
        default=0.0, ge=0, alias="sectionStartSeconds"
    )
    section_end_seconds: float | None = Field(
        default=None, gt=0, alias="sectionEndSeconds"
    )
    duration_seconds: float | None = Field(default=None, gt=0, alias="durationSeconds")
    beats_per_bar: int = Field(default=4, ge=2, le=16, alias="beatsPerBar")
    crossfade_seconds: float = Field(
        default=DEFAULT_CROSSFADE_SECONDS, gt=0, alias="crossfadeSeconds"
    )
    kick_threshold: float = Field(
        default=DEFAULT_KICK_THRESHOLD, ge=0, le=1, alias="kickThreshold"
    )
    fps: float = Field(default=DEFAULT_FPS, gt=0)

    @model_validator(mode="after")
    def check_section_order(self) -> Self:
        """Require the picked section end to follow its start.

        Returns:
            The validated request, unchanged.

        Raises:
            ValueError: When the section end precedes its start.
        """
        if (
            self.section_end_seconds is not None
            and self.section_end_seconds <= self.section_start_seconds
        ):
            msg = "section end must follow the section start"
            raise ValueError(msg)
        return self


class BuildResponse(BaseModel):
    """Result of the build operation.

    Attributes:
        outputs: File paths under ``bed`` (the finished ``bed.wav``)
            and ``hits`` (``music-hits.json``) in the request out_dir.
            Empty when the operation failed before building.
        findings: Findings the operation produced; a successful build
            produces none.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _error_finding(code: str, message: str, hint: str) -> Finding:
    """Build one error finding for a request the handler refuses.

    Args:
        code: Registered finding code (``CR-E21xx`` range).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def _resolve_beat_parity(
    samples: NDArray[np.float32],
    relative_grid: BeatGrid,
    *,
    section_length: float,
    beats_per_bar: int,
) -> tuple[BeatGrid, NDArray[np.float64], NDArray[np.float64]]:
    """Resolve the true beat period and phase from kick/snare parity.

    The onset fit can land on a subdivision of the beat (hats on every
    half beat at a slow tempo) or on hat offbeats half a beat from the
    real beats. Onset times cannot separate those cases, so the audio
    settles both: combined kick-plus-snare parity first (both live only
    on true beats, so a doubled or tripled period is accepted only when
    one parity group carries them decisively), then the half-beat phase
    shift when the shifted grid hears stronger kicks and snares.

    Args:
        samples: Decoded section samples at the analysis rate.
        relative_grid: Fitted grid on the section-relative timeline.
        section_length: Decoded section length in seconds.
        beats_per_bar: Beats per bar assumed for the grid.

    Returns:
        The resolved relative grid and the kick/snare strengths measured
        on its beats (for bar-one choice).
    """
    grid = relative_grid

    def strengths_at(
        phase: float,
    ) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
        """Kick/snare strengths for every beat strictly inside the section."""
        if grid.period_seconds <= 0:
            return np.zeros(0), np.zeros(0)
        # Beats on or past the section end have no audio to measure;
        # including a beat exactly at the end would score it zero and
        # dilute every mean it enters.
        count = max(0, int(np.ceil((section_length - phase) / grid.period_seconds)))
        times = [phase + beat * grid.period_seconds for beat in range(count)]
        kicks, snares = beat_strengths(samples, ANALYSIS_SAMPLE_RATE, times)
        return kicks, snares

    # Named kick_values, not kick_strengths, so these locals never shadow
    # the imported kick_strengths() the hits path calls.
    kick_values, snare_values = strengths_at(grid.phase_seconds)
    multiple, group_offset = resolve_period_multiple(
        kick_values + snare_values, base_period_seconds=grid.period_seconds
    )
    if multiple > 1:
        grid = BeatGrid(
            period_seconds=grid.period_seconds * multiple,
            phase_seconds=grid.phase_seconds + group_offset * relative_grid.period_seconds,
            beats_per_bar=beats_per_bar,
        )
        kick_values, snare_values = strengths_at(grid.phase_seconds)
    # A fit can also land the grid on hat offbeats half a beat from the
    # real beats; the audio itself settles that parity, because kicks
    # and snares are far stronger on the true beats. The shifted grid
    # starts half a beat later, so it can hold one beat fewer inside
    # the section; comparing raw sums would count that missing beat
    # against the shift, so both means run over the common prefix of
    # beats both grids actually have inside the section.
    shifted_phase = grid.phase_seconds + grid.period_seconds / 2
    shifted_kicks, shifted_snares = strengths_at(shifted_phase)
    common_beats = min(len(kick_values), len(shifted_kicks))
    current_mean = (
        float(np.mean(kick_values[:common_beats] + snare_values[:common_beats]))
        if common_beats
        else 0.0
    )
    shifted_mean = (
        float(np.mean(shifted_kicks[:common_beats] + shifted_snares[:common_beats]))
        if common_beats
        else 0.0
    )
    if shifted_mean > current_mean:
        grid = BeatGrid(
            period_seconds=grid.period_seconds,
            phase_seconds=shifted_phase,
            beats_per_bar=beats_per_bar,
        )
        kick_values, snare_values = shifted_kicks, shifted_snares
    return grid, kick_values, snare_values


def _analyse_section(source: Path, params: BuildRequest) -> LoopPlan:
    """Fit the source grid, choose bar one and plan the loop.

    Args:
        source: Source music file path.
        params: Validated build params.

    Returns:
        The loop plan for the snapped section. The source-timeline
        grid, bar offset and decoded section length are consumed
        inside (the plan already carries the snapped bounds, stretched
        periods and speed the render and hits need), so they are not
        handed back to a caller with nothing to do with them.

    Raises:
        RuntimeError: When ffmpeg cannot decode the section or probe
            the file end a multi-loop plan needs.
        BeatFitError: When no grid fits the section.
        SectionError: When the picked section runs past the end of the
            file, holds no whole bar to loop, or a loop seam tail
            would run past the end of the file.
    """
    samples = decode_mono(
        source,
        section_start=params.section_start_seconds,
        section_end=params.section_end_seconds,
    )
    section_length = len(samples) / ANALYSIS_SAMPLE_RATE
    # ffmpeg decodes only what exists: a section past EOF comes back
    # short (or empty) with exit 0, so compare the decoded span with the
    # picked one instead of silently planning over a shorter bed.
    if section_length <= 0:
        msg = "picked section starts beyond the end of the audio file"
        raise SectionError(msg)
    if params.section_end_seconds is not None:
        picked_length = params.section_end_seconds - params.section_start_seconds
        if section_length < picked_length - _SECTION_LENGTH_TOLERANCE_SECONDS:
            msg = "picked section extends beyond the end of the audio file"
            raise SectionError(msg)
    peaks = onset_peak_times(samples, ANALYSIS_SAMPLE_RATE)
    relative_grid = fit_beat_grid(peaks, beats_per_bar=params.beats_per_bar)
    relative_grid, kick_values, snare_values = _resolve_beat_parity(
        samples,
        relative_grid,
        section_length=section_length,
        beats_per_bar=params.beats_per_bar,
    )
    bar_offset = choose_bar_offset(
        kick_values, snare_values, beats_per_bar=params.beats_per_bar
    )
    grid = BeatGrid(
        period_seconds=relative_grid.period_seconds,
        phase_seconds=relative_grid.phase_seconds + params.section_start_seconds,
        beats_per_bar=params.beats_per_bar,
    )
    decoded_end = params.section_start_seconds + section_length
    # Cap the section the planner snaps at the decoded end (plus the
    # slack above): a picked end beyond EOF that passed the tolerance
    # check must not let the snapped end claim a bar boundary the
    # decoded audio does not hold.
    section_end = (
        decoded_end
        if params.section_end_seconds is None
        else min(
            params.section_end_seconds,
            decoded_end + _DECODED_END_SLACK_SECONDS,
        )
    )
    plan = plan_loop(
        grid,
        bar_offset=bar_offset,
        section_start=params.section_start_seconds,
        section_end=section_end,
        duration_seconds=params.duration_seconds,
        crossfade_seconds=params.crossfade_seconds,
    )
    if plan.loops > 1:
        # Every seam consumes crossfade * speed source seconds of tail
        # past the snapped end (loop.py trims that much). When the
        # section ends at EOF the tail does not exist and atrim would
        # silently shorten each copy, so every seam after the first
        # starts early by the missing length and the bed (and its hit
        # times) drift per loop. Measure the real file end and refuse
        # the plan instead; a mid-file section still uses the audio
        # that follows it, which the probe sees.
        tail_end = plan.section_end_seconds + plan.crossfade_seconds * plan.speed
        if tail_end > probe_duration_seconds(source):
            msg = "loop seam tail runs past the end of the audio file"
            raise SectionError(msg)
    return plan


def _hits_document(
    bed_path: Path, plan: LoopPlan, params: BuildRequest
) -> dict[str, object]:
    """Measure under-120 Hz kick hits on the finished bed.

    The bed starts on bar one by construction, so its beats sit at
    multiples of the stretched period from 0. Strength is relative to
    the loudest beat, as in kit music_hits.py; frames use the caller's
    frame rate.

    Args:
        bed_path: Finished bed wav to measure.
        plan: Loop plan that rendered the bed (stretched period).
        params: Validated build params (threshold and fps).

    Returns:
        The music-hits document: kick frames with strengths, the beat
        period in seconds, and the grid the TS side stamps as JSON.
    """
    samples = decode_mono(bed_path, section_start=0.0, section_end=None)
    # The bed holds whole bars by construction, so the beat count is
    # bars times beats per bar (the kit iterates exactly that range).
    # Deriving it from the decoded length floors a float quotient that
    # mathematically equals that integer and can drop the final beat
    # when the quotient lands just below it.
    beat_count = plan.bars * params.beats_per_bar
    beat_times = [beat * plan.beat_period_seconds for beat in range(beat_count)]
    # Kick-only path: measuring the finished bed reads no snare array,
    # so it must not pay for the snare bandpass of the whole bed either.
    kick_values = kick_strengths(samples, ANALYSIS_SAMPLE_RATE, beat_times)
    top = float(np.max(kick_values)) if len(kick_values) else 0.0
    kicks: list[list[float]] = []
    for index, strength in enumerate(kick_values):
        relative = float(strength) / top if top > 0 else 0.0
        if relative > params.kick_threshold:
            frame = round(beat_times[index] * params.fps)
            kicks.append([frame, round(relative, 2)])
    # The period is carried once, as ``beat_s`` (the kit music-hits
    # field name); no second alias is written for it to drift from.
    return {
        "kicks": kicks,
        "beat_s": round(plan.beat_period_seconds, 5),
        "bpm": round(60.0 / plan.beat_period_seconds, 3),
        "beats_per_bar": params.beats_per_bar,
        "fps": params.fps,
        "section_start_s": round(plan.section_start_seconds, 5),
        "section_end_s": round(plan.section_end_seconds, 5),
        "speed": round(plan.speed, 6),
        "bars": plan.bars,
        "loops": plan.loops,
    }


def _render_and_stamp(
    source: Path, plan: LoopPlan, params: BuildRequest, request: BridgeRequest
) -> BuildResponse:
    """Render the bed and hits into ``tmp_dir``, then stamp them to ``out_dir``.

    Rendering to the tmp folder first and moving at the end means a
    killed build never leaves a half-written bed under its final name.

    Args:
        source: Source music file path.
        plan: Loop plan that drives the render.
        params: Validated build params (duration, threshold, fps).
        request: The full bridge request, for the output folders.

    Returns:
        A response with ``bed`` and ``hits`` paths, or one decode
        finding (``CR-E2123``) and no outputs.
    """
    tmp_bed = Path(request.tmp_dir) / "bed.wav"
    out_bed = Path(request.out_dir) / "bed.wav"
    tmp_hits = Path(request.tmp_dir) / "music-hits.json"
    out_hits = Path(request.out_dir) / "music-hits.json"
    try:
        render_bed(source, tmp_bed, plan)
        hits = _hits_document(tmp_bed, plan, params)
        tmp_hits.parent.mkdir(parents=True, exist_ok=True)
        tmp_hits.write_text(json.dumps(hits), encoding="utf-8")
    except RuntimeError:
        return BuildResponse(
            outputs={},
            findings=[
                _error_finding(
                    DECODE_CODE,
                    "The music bed could not be rendered.",
                    "Check the audio file and ffmpeg, then run the node again.",
                )
            ],
        )
    out_bed.parent.mkdir(parents=True, exist_ok=True)
    out_hits.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(tmp_bed), str(out_bed))
    shutil.move(str(tmp_hits), str(out_hits))
    log_stderr(
        "info",
        "Music build done.",
        operation="build",
        beatPeriodSeconds=round(plan.beat_period_seconds, 5),
        bars=plan.bars,
        loops=plan.loops,
    )
    return BuildResponse(outputs={"bed": str(out_bed), "hits": str(out_hits)})


@node("build", BuildRequest, BuildResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def build_handler(params: BuildRequest, request: BridgeRequest) -> BuildResponse:
    """Build the looped bed and kick hits from the ``audio`` input.

    The handler stays the one dispatch for the operation: it validates
    the named input, runs the analysis stages and maps each typed stage
    error to its registered finding, so a failure reads the same no
    matter which stage raised it. Rendering is delegated to
    `_render_and_stamp`.

    Args:
        params: Validated build params.
        request: The full bridge request, for the audio input and the
            output folders.

    Returns:
        A response with ``bed`` and ``hits`` paths, or one error
        finding (``CR-E2110``, ``CR-E2121``, ``CR-E2122`` or
        ``CR-E2123``) and no outputs.
    """
    audio_path_value = request.inputs.get("audio")
    if audio_path_value is None:
        return BuildResponse(
            outputs={},
            findings=[
                _error_finding(
                    MISSING_INPUT_CODE,
                    "The build operation has no audio input.",
                    "Connect a music audio asset to the audio input of the music node.",
                )
            ],
        )
    source = Path(audio_path_value)
    log_stderr(
        "info",
        "Music build running.",
        operation="build",
        sectionStartSeconds=params.section_start_seconds,
        beatsPerBar=params.beats_per_bar,
    )
    try:
        plan = _analyse_section(source, params)
    except SectionError:
        return BuildResponse(
            outputs={},
            findings=[
                _error_finding(
                    SECTION_CODE,
                    "The picked section holds no whole bar to loop.",
                    "Pick a section inside the audio file that holds at least one "
                    "whole bar, or shorten the crossfade, then run again.",
                )
            ],
        )
    except BeatFitError:
        return BuildResponse(
            outputs={},
            findings=[
                _error_finding(
                    NO_GRID_CODE,
                    "No beat grid could be fitted to the music section.",
                    "Pick a section with a clear, steady beat, then run again.",
                )
            ],
        )
    except RuntimeError:
        return BuildResponse(
            outputs={},
            findings=[
                _error_finding(
                    DECODE_CODE,
                    "The music section could not be decoded.",
                    "Check the audio file exists and ffmpeg can read it, then run again.",
                )
            ],
        )
    return _render_and_stamp(source, plan, params, request)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m music.cutroom_node <operation>``.

    Args:
        argv: Arguments without the program name. Defaults to
            ``sys.argv[1:]``.

    Returns:
        The dispatch exit code (0, 1 or 2), or 2 when the invocation
        does not name exactly one operation.
    """
    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 1:
        log_stderr("error", "Expected exactly one operation argument.")
        return 2
    return int(run(arguments[0]))


if __name__ == "__main__":
    raise SystemExit(main())
