"""The ffmpeg grade encode for the grade tool (task P4.05).

The chain follows the proven Studio night-grade shape: light
``hqdn3d`` denoise in 16 bit on the Apple Log path (playbook
2026-11-04: denoise before grading; ffmpeg's nlmeans is 8-bit only),
convert to RGB, ``lut3d`` with the baked technical-plus-look cube,
then back out as Rec.709 tv with explicit colour tags at the end of
the chain (playbook 2026-11-18: ffmpeg writes H.264 colour tags from
the frames, so ``setparams`` closes the filtergraph and the encoder
flags repeat it). LUT files are referenced by basename with the
process cwd set to their folder, the pattern the video-color-grade
skill keeps because colons in paths break filter options.
"""

import shutil
import subprocess
from pathlib import Path
from typing import Final

from grade.lut import GradeKind, bake_lut
from grade.probe import LOCAL_PROTOCOLS, ColorMetadata, audio_streams

__all__ = [
    "DENOISE_FILTER",
    "run_grade_encode",
]

DENOISE_FILTER: Final = "hqdn3d=0.6:3:1.2:6"
"""Light denoise values from the 2026-11-04 high-ISO lesson: luma NR
kept light so the face does not turn waxy, chroma stronger than luma."""

_DEFAULT_INPUT_SPACE: Final = {"rec709": "bt709", "hlg": "bt2020nc", "apple-log": "bt2020"}
"""Matrix assumed per kind when the file itself reports none."""

_GRADE_CRF: Final = "10"
"""x264 CRF of the graded intermediate: near-transparent, since the
base render downstream re-encodes from this picture."""

_AUDIO_REENCODE_BITRATE: Final = "192k"
"""AAC bitrate when a non-AAC source stream (for example the PCM a
MOV records) is re-encoded for the graded MP4: high enough for
voice and music bed work, since the base render re-encodes again."""


def _is_four_k(metadata: ColorMetadata) -> bool:
    """Apply the machine 4K rule: width 3840 or height 2160 forces 2 threads.

    The metadata carries display dimensions (probe applies rotation),
    matching the autorotated decode this encode runs, so a
    quarter-turn source is judged at the size actually decoded.
    """
    return metadata.width >= 3840 or metadata.height >= 2160


def _look_is_neutral(saturation: float, s_curve_gain: float, warm_skin: float) -> bool:
    """Report whether the look stage would leave every pixel unchanged."""
    return saturation == 1.0 and s_curve_gain == 1.0 and warm_skin == 0.0


def build_filter_chain(
    *,
    kind: GradeKind,
    metadata: ColorMetadata,
    denoise: bool,
    bake_cube_name: str | None,
    preset_cube_name: str | None,
) -> str:
    """Assemble the ffmpeg video filter chain for one grade.

    Args:
        kind: Detected input colour kind.
        metadata: Probed colour metadata of the source.
        denoise: Whether to prepend the light 16-bit denoise.
        bake_cube_name: Basename of the baked LUT in the LUT folder,
            or None when the base plus look is the identity.
        preset_cube_name: Basename of the preset LUT copy, or None.

    Returns:
        The comma-joined filter chain text.
    """
    ten_bit = metadata.bit_depth >= 10
    parts: list[str] = []
    if denoise:
        # Denoise in 16-bit YUV before grading (2026-11-04): lifting
        # night Apple Log afterwards would bake the noise in.
        parts.append(f"format={'yuv444p16le' if ten_bit else 'yuv444p'}")
        parts.append(DENOISE_FILTER)
    input_space = (
        metadata.color_space if metadata.color_space != "unknown" else _DEFAULT_INPUT_SPACE[kind]
    )
    input_range = metadata.color_range if metadata.color_range != "unknown" else "tv"
    parts.append(f"scale=in_color_matrix={input_space}:in_range={input_range}:flags=lanczos")
    parts.append(f"format={'gbrp16le' if ten_bit else 'gbrp'}")
    if bake_cube_name is not None:
        parts.append(f"lut3d={bake_cube_name}:interp=tetrahedral")
    if preset_cube_name is not None:
        parts.append(f"lut3d={preset_cube_name}:interp=tetrahedral")
    parts.append("scale=out_color_matrix=bt709:out_range=tv:flags=lanczos")
    parts.append(f"format={'yuv420p10le' if ten_bit else 'yuv420p'}")
    # Colour tags last in the chain (2026-11-18 lesson): encoder-only
    # flags left primaries and transfer unknown on reel 07 and 11.
    parts.append("setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv")
    return ",".join(parts)


def run_grade_encode(
    source: Path,
    output: Path,
    *,
    kind: GradeKind,
    metadata: ColorMetadata,
    exposure_stops: float,
    saturation: float,
    s_curve_gain: float,
    warm_skin: float,
    denoise: bool,
    preset_lut: Path | None,
    lut_dir: Path,
) -> None:
    """Grade one media file into ``output`` with ffmpeg.

    Duration, frame rate, dimensions and audio are preserved; the
    video is re-encoded once at near-transparent quality and tagged
    Rec.709 tv. The baked cube lands in ``lut_dir`` and ffmpeg runs
    with that folder as cwd so the LUT basenames cannot collide with
    filter-option colons.

    Args:
        source: Input media file.
        output: Destination file (the tool's tmp path).
        kind: Detected input colour kind.
        metadata: Probed colour metadata of the source.
        exposure_stops: Linear-light exposure before the tone map.
        saturation: Look saturation multiplier; 1 is neutral.
        s_curve_gain: Look S-curve gain; 1 is neutral.
        warm_skin: Look warm-skin amount in 0..1.
        denoise: Whether to denoise before grading.
        preset_lut: Optional preset ``.cube`` to apply after the base.
        lut_dir: Folder holding the baked and copied cube files.

    Raises:
        RuntimeError: When ffmpeg fails, carrying its stderr tail.
    """
    lut_dir.mkdir(parents=True, exist_ok=True)
    bake_cube_name: str | None = None
    if kind != "rec709" or not _look_is_neutral(saturation, s_curve_gain, warm_skin):
        bake_cube_name = "grade-base.cube"
        bake_lut(
            lut_dir / bake_cube_name,
            kind,
            exposure_stops=exposure_stops,
            saturation=saturation,
            s_curve_gain=s_curve_gain,
            warm_skin=warm_skin,
        )
    preset_cube_name: str | None = None
    if preset_lut is not None:
        preset_cube_name = "preset-look.cube"
        # Copy beside the baked cube so both lut3d filters share the
        # cwd-basename pattern regardless of where the preset lives.
        shutil.copyfile(preset_lut, lut_dir / preset_cube_name)
    chain = build_filter_chain(
        kind=kind,
        metadata=metadata,
        denoise=denoise,
        bake_cube_name=bake_cube_name,
        preset_cube_name=preset_cube_name,
    )
    command: list[str] = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        LOCAL_PROTOCOLS,
    ]
    if _is_four_k(metadata):
        command += ["-threads", "2"]
    # Map the probed picture stream by its absolute index (review
    # finding 6): the encode must grade the stream the probe read,
    # never a same-typed neighbour a default pick might choose.
    command += ["-i", str(source), "-map", f"0:{metadata.video_stream_index}"]
    # Every audio stream maps with its own codec decision (review
    # findings 5 and 6): AAC is native to the MP4 output and copies
    # losslessly; any other codec a MOV camera records (PCM above
    # all) can fail in ffmpeg's MP4 muxer when copied, so it is
    # re-encoded to AAC instead. No stream is dropped behind the first.
    source_audio_streams = audio_streams(source)
    if not source_audio_streams:
        command += ["-an"]
    else:
        for output_audio_index, (source_stream_index, codec_name) in enumerate(
            source_audio_streams
        ):
            command += ["-map", f"0:{source_stream_index}"]
            if codec_name == "aac":
                command += [f"-c:a:{output_audio_index}", "copy"]
            else:
                command += [
                    f"-c:a:{output_audio_index}",
                    "aac",
                    f"-b:a:{output_audio_index}",
                    _AUDIO_REENCODE_BITRATE,
                ]
    command += ["-vf", chain, "-c:v", "libx264", "-preset", "medium", "-crf", _GRADE_CRF]
    if _is_four_k(metadata):
        command += ["-threads", "2"]
    command += [
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        "-color_range",
        "tv",
        "-y",
        str(output),
    ]
    result = subprocess.run(command, cwd=lut_dir, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        detail = result.stderr.strip()[-2000:] or f"exit {result.returncode}"
        raise RuntimeError(f"ffmpeg grade encode failed for {source}: {detail}")
