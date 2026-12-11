"""The music bridge tool: one ``build`` operation (task P6.02).

Run as ``python -m music.cutroom_node build``, it reads one request on
stdin (architecture.md section 6), decodes the ``audio`` input section,
fits a robust beat grid, chooses bar one from kick and snare strength,
loops whole bars with crossfades on the beat into ``bed.wav``, measures
under-120 Hz kick hits on the finished bed and writes
``music-hits.json``, then answers with the single JSON response.

Finding codes: the missing-input code is the registered ``CR-E2110``.
The grid, section and decode codes (``CR-E2121`` to ``CR-E2123``) are
local to this tool until the P6 gate registers the 212x range, the same
local-fallback pattern the earlier bridge tools used before the P2 gate
registered their codes.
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
from music.analysis import ANALYSIS_SAMPLE_RATE, decode_mono, onset_peak_times
from music.grid import (
    BeatGrid,
    LoopPlan,
    choose_bar_offset,
    fit_beat_grid,
    plan_loop,
)
from music.kicks import beat_strengths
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
"""Finding code when no beat grid fits the section (local until P6 gate)."""

SECTION_CODE: Final = "CR-E2122"
"""Finding code for a section that holds no whole bar (local until gate)."""

DECODE_CODE: Final = "CR-E2123"
"""Finding code for an undecodable input or failed render (local)."""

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
        crossfade_seconds: Loop-seam crossfade in seconds.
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
        code: Registry or local tool code (``CR-E21xx`` range).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def _analyse_section(
    source: Path, params: BuildRequest
) -> tuple[BeatGrid, int, LoopPlan, float]:
    """Fit the source grid, choose bar one and plan the loop.

    Args:
        source: Source music file path.
        params: Validated build params.

    Returns:
        The source-timeline grid, bar offset, loop plan and section
        length in seconds (the decoded span, for the open-ended case).

    Raises:
        RuntimeError: When ffmpeg cannot decode the section.
        ValueError: When no grid fits or the section holds no whole bar.
    """
    samples = decode_mono(
        source,
        section_start=params.section_start_seconds,
        section_end=params.section_end_seconds,
    )
    section_length = len(samples) / ANALYSIS_SAMPLE_RATE
    peaks = onset_peak_times(samples, ANALYSIS_SAMPLE_RATE)
    relative_grid = fit_beat_grid(peaks, beats_per_bar=params.beats_per_bar)

    def strengths_at(
        phase: float,
    ) -> tuple[NDArray[np.float64], NDArray[np.float64], list[float]]:
        """Kick/snare strengths for every beat of one candidate phase."""
        if relative_grid.period_seconds <= 0:
            return np.zeros(0), np.zeros(0), []
        count = int((section_length - phase) // relative_grid.period_seconds) + 1
        times = [phase + beat * relative_grid.period_seconds for beat in range(max(0, count))]
        kicks, snares = beat_strengths(samples, ANALYSIS_SAMPLE_RATE, times)
        return kicks, snares, times

    kick_strengths, snare_strengths, _beat_times = strengths_at(
        relative_grid.phase_seconds
    )
    # A subdivision fit can land the grid on hat offbeats half a beat
    # from the real beats; the audio itself settles the parity, because
    # kicks and snares are far stronger on the true beats.
    shifted_phase = relative_grid.phase_seconds + relative_grid.period_seconds / 2
    shifted_kicks, shifted_snares, _shifted_times = strengths_at(shifted_phase)
    if float(np.sum(shifted_kicks) + np.sum(shifted_snares)) > float(
        np.sum(kick_strengths) + np.sum(snare_strengths)
    ):
        relative_grid = BeatGrid(
            period_seconds=relative_grid.period_seconds,
            phase_seconds=shifted_phase,
            beats_per_bar=params.beats_per_bar,
        )
        kick_strengths, snare_strengths = shifted_kicks, shifted_snares
    bar_offset = choose_bar_offset(
        kick_strengths, snare_strengths, beats_per_bar=params.beats_per_bar
    )
    grid = BeatGrid(
        period_seconds=relative_grid.period_seconds,
        phase_seconds=relative_grid.phase_seconds + params.section_start_seconds,
        beats_per_bar=params.beats_per_bar,
    )
    section_end = (
        params.section_end_seconds
        if params.section_end_seconds is not None
        else params.section_start_seconds + section_length
    )
    plan = plan_loop(
        grid,
        bar_offset=bar_offset,
        section_start=params.section_start_seconds,
        section_end=section_end,
        duration_seconds=params.duration_seconds,
        crossfade_seconds=params.crossfade_seconds,
    )
    return grid, bar_offset, plan, section_length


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
    bed_length = len(samples) / ANALYSIS_SAMPLE_RATE
    beat_count = int(bed_length // plan.beat_period_seconds)
    beat_times = [beat * plan.beat_period_seconds for beat in range(beat_count)]
    kick_strengths, _snare = beat_strengths(
        samples, ANALYSIS_SAMPLE_RATE, beat_times
    )
    top = float(np.max(kick_strengths)) if len(kick_strengths) else 0.0
    kicks: list[list[float]] = []
    for index, strength in enumerate(kick_strengths):
        relative = float(strength) / top if top > 0 else 0.0
        if relative > params.kick_threshold:
            frame = round(beat_times[index] * params.fps)
            kicks.append([frame, round(relative, 2)])
    return {
        "kicks": kicks,
        "beat_s": round(plan.beat_period_seconds, 5),
        "period_s": round(plan.beat_period_seconds, 5),
        "bpm": round(60.0 / plan.beat_period_seconds, 3),
        "beats_per_bar": params.beats_per_bar,
        "fps": params.fps,
        "section_start_s": round(plan.section_start_seconds, 5),
        "section_end_s": round(plan.section_end_seconds, 5),
        "speed": round(plan.speed, 6),
        "bars": plan.bars,
        "loops": plan.loops,
    }


@node("build", BuildRequest, BuildResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def build_handler(params: BuildRequest, request: BridgeRequest) -> BuildResponse:
    """Build the looped bed and kick hits from the ``audio`` input.

    The bed is rendered to ``tmp_dir`` first and moved at the end, so a
    killed build never leaves a half-written bed in ``out_dir``.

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
        _grid, _bar_offset, plan, _section_length = _analyse_section(source, params)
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
    except ValueError as error:
        text = str(error)
        if "at least one whole bar" in text or "crossfade" in text or "shorter" in text:
            return BuildResponse(
                outputs={},
                findings=[
                    _error_finding(
                        SECTION_CODE,
                        "The picked section holds no whole bar to loop.",
                        "Pick a longer music section, or shorten the crossfade, then run again.",
                    )
                ],
            )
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

    tmp_bed = Path(request.tmp_dir) / "bed.wav"
    out_bed = Path(request.out_dir) / "bed.wav"
    tmp_hits = Path(request.tmp_dir) / "music-hits.json"
    out_hits = Path(request.out_dir) / "music-hits.json"
    try:
        render_bed(source, tmp_bed, plan, duration_seconds=params.duration_seconds)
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
    return BuildResponse(
        outputs={"bed": str(out_bed), "hits": str(out_hits)}
    )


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
