"""Whole-bar bed rendering with ffmpeg (task P6.02).

The filtergraph follows kit ``music.py``: trim the snapped section
(plus one crossfade of tail), resample to 48 kHz stereo, tempo-stretch
with ``atempo``, split, chain the loops with triangular ``acrossfade``
seams on the beat, trim to the target length and fade the last 4 ms
out so the bed never ends on a click.

One deliberate deviation from the kit script: its crossfade number
was used raw on both sides of ``atempo``, so at any speed other than
1 the ``acrossfade`` overlap did not match the stretched tail and
every seam drifted by ``crossfade * (1 - 1/speed)``. Here the plan's
crossfade is a finished-bed length and the trimmed tail is
``crossfade * speed`` source seconds, so after the stretch the tail
and the seam are the same length and each loop advances the bed by
exactly one stretched section.

Tempo factors outside the portable 0.5 to 2 ``atempo`` range are
chained by powers of two, mirroring the media package's ``atempo()``
helper (``packages/media/src/filters/audio.ts``): 4 becomes
``atempo=2,atempo=2`` and 0.25 becomes ``atempo=0.5,atempo=0.5``. A
single out-of-range factor fails rendering on ffmpeg builds with the
narrow range, and that failure would read as a decode error.
"""

import math
import subprocess
from pathlib import Path
from typing import Final

from music.grid import LoopPlan

__all__ = ["build_filtergraph", "render_bed"]

FADE_OUT_SECONDS: Final = 0.004
"""Final fade length in seconds (kit music.py value)."""

OUTPUT_SAMPLE_RATE: Final = 48000
"""Bed sample rate in Hz: the kit beds are 48 kHz stereo float."""

_MODE: Final = "tri"
"""Crossfade curve name for acrossfade (kit music.py uses triangular)."""


def _atempo_chain(speed: float) -> str:
    """Build ``atempo`` filter text for one tempo factor.

    Factors outside the portable 0.5 to 2 range every ffmpeg build
    accepts are chained by powers of two, exactly as the media
    package's ``atempo()`` helper (``packages/media/src/filters/audio.ts``)
    does: halving and doubling are exact in binary floating point, so
    chained factors format cleanly at six decimals.

    Args:
        speed: Tempo factor from the loop plan (above 1 speeds up).

    Returns:
        One ``atempo`` filter or a comma chain of them.

    Raises:
        ValueError: When the speed is not a finite positive number.
    """
    if not math.isfinite(speed) or speed <= 0:
        msg = f"atempo speed must be a finite positive number, got {speed!r}"
        raise ValueError(msg)
    factors: list[float] = []
    remaining = speed
    while remaining > 2:
        factors.append(2.0)
        remaining /= 2
    while remaining < 0.5:
        factors.append(0.5)
        remaining /= 0.5
    factors.append(remaining)
    return ",".join(f"atempo={factor:.6f}" for factor in factors)


def _chain_head(plan: LoopPlan, *, loops: int) -> str:
    """Build the shared trim/stretch/split head of the filtergraph.

    Args:
        plan: Loop plan carrying the snapped section and speed.
        loops: How many section copies the split must produce.

    Returns:
        The head chain ending at the first section label.
    """
    # The tail is trimmed in source seconds and stretched by atempo,
    # so trimming crossfade * speed source seconds leaves exactly
    # crossfade bed seconds for the acrossfade overlap to consume.
    chain = (
        f"[0:a]atrim={plan.section_start_seconds:.5f}:"
        f"{plan.section_end_seconds + plan.crossfade_seconds * plan.speed:.5f},"
        "asetpts=PTS-STARTPTS,"
        f"aresample={OUTPUT_SAMPLE_RATE},"
        "aformat=channel_layouts=stereo,"
        f"{_atempo_chain(plan.speed)}"
    )
    if loops > 1:
        chain += f",asplit={loops}" + "".join(f"[s{index}]" for index in range(loops))
    else:
        chain += "[s0]"
    return chain


def build_filtergraph(plan: LoopPlan) -> str:
    """Build the ffmpeg filter_complex graph for one loop plan.

    The plan is the single source for the target length: its
    ``duration_seconds`` when set, else one stretched pass over the
    snapped section.

    Args:
        plan: Loop plan with snapped section, speed, loop count and
            target duration.

    Returns:
        The full graph string, ending at the ``[out]`` label.

    Raises:
        ValueError: When the plan speed is not finite and positive.
    """
    # The head validates the speed (finite and positive) before the
    # total below divides by it.
    parts = [_chain_head(plan, loops=plan.loops)]
    total = (
        plan.duration_seconds
        if plan.duration_seconds is not None
        else (plan.section_end_seconds - plan.section_start_seconds) / plan.speed
    )
    previous = "s0"
    for index in range(1, plan.loops):
        parts.append(
            f"[{previous}][s{index}]acrossfade=d={plan.crossfade_seconds:.6f}"
            f":c1={_MODE}:c2={_MODE}[c{index}]"
        )
        previous = f"c{index}"
    fade_start = max(0.0, total - FADE_OUT_SECONDS)
    parts.append(
        f"[{previous}]atrim=0:{total:.5f},"
        f"afade=t=out:st={fade_start:.5f}:d={FADE_OUT_SECONDS:.5f}[out]"
    )
    return ";".join(parts)


def render_bed(
    source: Path,
    output: Path,
    plan: LoopPlan,
) -> None:
    """Render the looped bed wav with ffmpeg to ``output``.

    Args:
        source: Source music file (any ffmpeg-readable audio).
        output: Destination wav path inside the request tmp folder.
        plan: Loop plan for the snapped section, carrying the target
            bed length.

    Raises:
        RuntimeError: When ffmpeg exits non-zero; the message carries
            the tail of its stderr so the handler can report it.
    """
    output.parent.mkdir(parents=True, exist_ok=True)
    graph = build_filtergraph(plan)
    command = [
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-i",
        str(source),
        "-filter_complex",
        graph,
        "-map",
        "[out]",
        "-c:a",
        "pcm_f32le",
        str(output),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        tail = "\n".join(result.stderr.splitlines()[-5:])
        msg = f"ffmpeg could not render the music bed: {tail}"
        raise RuntimeError(msg)
