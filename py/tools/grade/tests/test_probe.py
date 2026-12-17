"""Tests for the grade probe and region measurement (task P4.05).

Ports the behaviours of Studio's ``grade_check.py``: colour metadata
and expected-transform text, input colour detection (Rec.709, HLG,
Apple Log tag), even-pixel region crops, and signalstats measurement
normalised across bit depths. Synthetic clips are generated with
ffmpeg in a pytest temp directory.
"""

import shutil
import subprocess
from dataclasses import replace
from pathlib import Path

import pytest
from grade.pipeline import _is_four_k
from grade.probe import (
    ColorMetadata,
    InputColourError,
    audio_streams,
    crop_pixels,
    detect_input_colour,
    expected_transform,
    has_audio_stream,
    measure_region,
    media_duration_seconds,
    probe_color,
    skin_region_from_matte,
    video_frame_timestamps,
)
from grade.rotation import display_rotation

needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="needs FFmpeg and FFprobe",
)


def _clip(
    directory: Path, name: str, vf: str, extra_args: list[str], pix_fmt: str = "yuv420p"
) -> Path:
    """Generate one small solid-colour clip with the given colour tagging.

    Args:
        directory: Temp directory holding the clip.
        name: Output file name.
        vf: Video filter chain (may be empty for a plain encode).
        extra_args: Extra ffmpeg arguments (metadata tags).
        pix_fmt: Pixel format of the encoded clip.

    Returns:
        Path of the generated clip.
    """
    path = directory / name
    command = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=#808080:s=64x64:r=25:d=0.4",
    ]
    if vf:
        command += ["-vf", vf]
    command += ["-c:v", "libx264" if pix_fmt == "yuv420p" else "ffv1", "-pix_fmt", pix_fmt]
    command += extra_args
    command += ["-y", str(path)]
    subprocess.run(command, capture_output=True, check=True)
    return path


@pytest.fixture()
def clips(tmp_path: Path) -> dict[str, Path]:
    """Generate the tagged clips the probe tests read.

    Args:
        tmp_path: Pytest temp directory for the clips.

    Returns:
        Mapping of clip kind to path: rec709, hlg, apple_log, untagged, slog709.
    """
    return {
        "rec709": _clip(
            tmp_path,
            "rec709.mp4",
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
            [],
        ),
        "hlg": _clip(
            tmp_path,
            "hlg.mkv",
            "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv",
            [],
            pix_fmt="yuv420p10le",
        ),
        "apple_log": _clip(
            tmp_path,
            "apple.mkv",
            "",
            ["-metadata:s:v:0", "com.apple.proapps.imageFormat=Apple Log"],
            pix_fmt="yuv420p10le",
        ),
        "untagged": _clip(tmp_path, "plain.mp4", "", []),
        "slog709": _clip(
            tmp_path,
            "slog.mkv",
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
            ["-metadata:s:v:0", "camera=S-Log3"],
        ),
    }


def test_expected_transform_strings() -> None:
    """Each transfer family gets its Studio grade_check transform text."""
    assert expected_transform("arib-std-b67", "bt2020", "tv", {}).startswith("HLG")
    assert expected_transform("smpte2084", "bt2020", "tv", {}).startswith("PQ")
    assert "Camera Log" in expected_transform(
        "unknown", "bt2020", "tv", {"imageFormat": "Apple Log"}
    )
    # A hyphenated bare-log tag on a bt709 file is still a log hint, so
    # the check report must not call it plain Rec.709 SDR (review
    # P4.05 finding 6): detect_input_colour already rejects it, and
    # expected_transform must agree.
    assert "Camera Log" in expected_transform("bt709", "bt709", "tv", {"camera": "S-Log3"})
    assert "Camera Log" in expected_transform("bt709", "bt709", "tv", {"camera": "V-Log"})
    assert expected_transform("bt709", "bt709", "tv", {}).startswith("Rec.709 SDR")
    assert expected_transform("unknown", "unknown", "unknown", {}).startswith("Untagged")


def test_crop_pixels_even_bounds() -> None:
    """Normalized rects become even pixel crops clamped inside the frame."""
    assert crop_pixels((0.0, 0.0, 1.0, 1.0), 64, 64) == (0, 0, 64, 64)
    assert crop_pixels((0.25, 0.25, 0.5, 0.5), 64, 64) == (16, 16, 32, 32)
    # Odd edges round down to even numbers, per the Studio crop.
    assert crop_pixels((0.26, 0.26, 0.5, 0.5), 65, 65) == (16, 16, 32, 32)


@needs_ffmpeg
def test_probe_rec709_metadata(clips: dict[str, Path]) -> None:
    """A bt709-tagged clip probes as Rec.709 SDR at 8 bit.

    Args:
        clips: The generated tagged clips.
    """
    meta = probe_color(clips["rec709"])
    assert meta.color_transfer == "bt709"
    assert meta.bit_depth == 8
    assert meta.expected_transform.startswith("Rec.709 SDR")
    assert detect_input_colour(meta) == "rec709"


@needs_ffmpeg
def test_probe_hlg_and_apple_log_detection(clips: dict[str, Path]) -> None:
    """HLG transfer detects hlg; an Apple Log tag detects apple-log.

    Args:
        clips: The generated tagged clips.
    """
    assert detect_input_colour(probe_color(clips["hlg"])) == "hlg"
    apple = probe_color(clips["apple_log"])
    assert apple.bit_depth == 10
    assert "Camera Log" in apple.expected_transform
    assert detect_input_colour(apple) == "apple-log"


@needs_ffmpeg
def test_probe_untagged_is_undetectable(clips: dict[str, Path]) -> None:
    """An untagged clip raises the undetectable-colour error for auto.

    Args:
        clips: The generated tagged clips.
    """
    meta = probe_color(clips["untagged"])
    with pytest.raises(InputColourError, match="could not"):
        detect_input_colour(meta)


def _metadata(transfer: str, tags: dict[str, str]) -> ColorMetadata:
    """Build bare Rec.709-style metadata for detection branch tests.

    Args:
        transfer: Colour transfer tag under test.
        tags: Stream tags under test.

    Returns:
        Metadata with the given transfer and tags, Rec.709 otherwise.
    """
    return ColorMetadata(
        width=64,
        height=64,
        pixel_format="yuv420p",
        color_range="tv",
        color_space="bt709",
        color_transfer=transfer,
        color_primaries="bt709",
        bit_depth=8,
        expected_transform="",
        tags=tags,
    )


def test_detect_bare_slog_or_vlog_hint_on_bt709_is_undetectable() -> None:
    """A bt709-tagged file with an S-Log/V-Log hint must not grade as Rec.709."""
    with pytest.raises(InputColourError, match="log hint"):
        detect_input_colour(_metadata("bt709", {"camera": "S-Log3"}))
    with pytest.raises(InputColourError, match="log hint"):
        detect_input_colour(_metadata("bt709", {"camera": "V-Log"}))
    with pytest.raises(InputColourError, match="log hint"):
        detect_input_colour(_metadata("slog3", {}))


def test_detect_apple_log_tag_wins_over_bare_log_hint() -> None:
    """Only an Apple Log tag proves Apple Log, even beside other hints."""
    meta = _metadata("bt709", {"imageFormat": "Apple Log", "camera": "S-Log3"})
    assert detect_input_colour(meta) == "apple-log"


def test_detect_ignores_title_and_comment_log_words() -> None:
    """Titles and comments are prose, never camera colour metadata.

    A bt709 file titled "Weekend vlog" must still detect as rec709 (the
    old whole-tag substring search raised the bare-log error), and a
    comment mentioning Apple Log must not prove an Apple Log source.
    """
    assert detect_input_colour(_metadata("bt709", {"title": "Weekend vlog"})) == "rec709"
    assert detect_input_colour(_metadata("bt709", {"comment": "Apple Log tutorial"})) == "rec709"
    assert detect_input_colour(_metadata("bt709", {"title": "Apple Log"})) == "rec709"


def test_detect_requires_exact_values_on_recognized_camera_fields() -> None:
    """Only recognized camera/profile fields with exact values count.

    Prose inside a recognized field ("my slog3 camera", "Apple Log
    tutorial") is not an exact profile value, while the exact Apple
    Log value on the Apple imageFormat field still detects.
    """
    assert detect_input_colour(_metadata("bt709", {"camera": "my slog3 camera"})) == "rec709"
    assert (
        detect_input_colour(_metadata("bt709", {"imageFormat": "Apple Log tutorial"})) == "rec709"
    )
    apple = _metadata("bt709", {"com.apple.proapps.imageFormat": " Apple Log "})
    assert detect_input_colour(apple) == "apple-log"


def test_expected_transform_shares_the_title_safe_detection() -> None:
    """The check report text follows the same recognized-field rule."""
    assert expected_transform("bt709", "bt709", "tv", {"title": "Weekend vlog"}).startswith(
        "Rec.709 SDR"
    )
    assert expected_transform("bt709", "bt709", "tv", {"comment": "Apple Log tutorial"}).startswith(
        "Rec.709 SDR"
    )
    assert "Camera Log" in expected_transform("bt709", "bt709", "tv", {"imageFormat": "Apple Log"})


def test_detect_pq_transfer_is_unsupported() -> None:
    """A PQ transfer raises the unsupported-colour error for auto."""
    with pytest.raises(InputColourError, match="PQ"):
        detect_input_colour(_metadata("smpte2084", {}))


@needs_ffmpeg
def test_probe_slog_tagged_bt709_clip_is_undetectable(clips: dict[str, Path]) -> None:
    """A real bt709 clip carrying an S-Log tag raises for auto detection.

    Args:
        clips: The generated tagged clips.
    """
    meta = probe_color(clips["slog709"])
    assert meta.color_transfer == "bt709"
    with pytest.raises(InputColourError, match="log hint"):
        detect_input_colour(meta)


@needs_ffmpeg
def test_measure_region_reads_solid_grey(clips: dict[str, Path]) -> None:
    """Signalstats on a solid #808080 region reports mid luma, no spread.

    Args:
        clips: The generated tagged clips.
    """
    stats = measure_region(clips["rec709"], 0.2, (16, 16, 32, 32), 8)
    # Limited-range Y of #808080 sits near 126 of 255.
    assert stats.yavg == pytest.approx(126, abs=6)
    assert stats.ymin > 100
    assert stats.ymax < 155


@needs_ffmpeg
def test_measure_region_normalises_ten_bit(clips: dict[str, Path]) -> None:
    """The same grey in 10 bit measures within 2 levels of the 8-bit read.

    Args:
        clips: The generated tagged clips.
    """
    meta8 = probe_color(clips["rec709"])
    meta10 = probe_color(clips["hlg"])
    stats8 = measure_region(clips["rec709"], 0.2, (16, 16, 32, 32), meta8.bit_depth)
    stats10 = measure_region(clips["hlg"], 0.2, (16, 16, 32, 32), meta10.bit_depth)
    assert abs(stats10.yavg - stats8.yavg) <= 2.0


@needs_ffmpeg
def test_duration_and_audio_detection(clips: dict[str, Path]) -> None:
    """Duration reads 0.4 s for the fixture clips; they carry no audio.

    Args:
        clips: The generated tagged clips.
    """
    assert media_duration_seconds(clips["rec709"]) == pytest.approx(0.4, abs=0.05)
    assert has_audio_stream(clips["rec709"]) is False


@needs_ffmpeg
def test_skin_region_from_matte_boxes_the_head(tmp_path: Path) -> None:
    """A white person box in a black matte yields its top-centre head box."""
    matte = tmp_path / "matte.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=100x100:r=25:d=0.4",
            "-vf",
            "drawbox=x=40:y=10:w=20:h=60:color=white:t=fill",
            "-c:v",
            "ffv1",
            "-pix_fmt",
            "gray",
            "-y",
            str(matte),
        ],
        capture_output=True,
        check=True,
    )
    region = skin_region_from_matte(matte, 0.1, 100, 100)
    # Head box inside the drawn person rect (x 40..60, y 10..70).
    assert 0.44 < region[0] < 0.52
    assert 0.09 < region[1] < 0.13
    assert region[0] + region[2] <= 1.0
    assert region[1] + region[3] <= 1.0


@needs_ffmpeg
def test_probe_rotated_source_reports_display_dimensions(tmp_path: Path) -> None:
    """A quarter-turn source probes at its display (autorotated) size.

    The coded frame is 128x64 landscape; a -90 display matrix makes
    ffmpeg decode it as 64x128 portrait, which is what the grade
    encode produces and what skin crops and the 4K thread rule must
    judge. Current ffmpeg writes a display matrix only from an input
    ``-display_rotation`` during a stream-copy remux (the ingest
    test's pattern).

    Args:
        tmp_path: Pytest temp directory for the rotated fixture.
    """
    scratch = tmp_path / "rotation-scratch.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=#808080:s=128x64:r=25:d=0.4",
            "-vf",
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-y",
            str(scratch),
        ],
        capture_output=True,
        check=True,
    )
    rotated = tmp_path / "rotated.mov"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-display_rotation:v:0",
            "-90",
            "-i",
            str(scratch),
            "-c",
            "copy",
            str(rotated),
        ],
        capture_output=True,
        check=True,
    )
    meta = probe_color(rotated)
    assert (meta.width, meta.height) == (64, 128)
    assert meta.rotation == 270


def test_display_rotation_reads_tag_case_insensitively_and_float_strings() -> None:
    """The legacy rotate tag fallback accepts any key case and "90.0".

    Containers disagree about tag case (Matroska stores ``ROTATE``,
    MP4 ``rotate``) and some muxers write the angle as a float
    string; both spellings must still swap the display dimensions.
    """
    assert display_rotation({}, {"rotate": "90"}) == 90
    assert display_rotation({}, {"ROTATE": "90"}) == 90
    assert display_rotation({}, {"Rotate": "90.0"}) == 90
    assert display_rotation({}, {"rotate": "-90"}) == 270
    assert display_rotation({}, {"rotate": "not-a-number"}) == 0
    assert display_rotation({}, {}) == 0
    # Side-data still wins over the tag when both are present.
    stream = {"side_data_list": [{"rotation": -90}]}
    assert display_rotation(stream, {"rotate": "90"}) == 270


@needs_ffmpeg
def test_probe_tag_only_rotation_swaps_display_dimensions(tmp_path: Path) -> None:
    """A Matroska ROTATE tag with no display matrix still swaps dims.

    This pins the legacy tag fallback end to end: the coded frame is
    128x64, the file carries only a ``rotate=90`` stream tag (stored
    uppercase by the Matroska muxer), and the probe must report the
    64x128 display size ffmpeg autorotates to.

    Args:
        tmp_path: Pytest temp directory for the tagged fixture.
    """
    tagged = tmp_path / "tag-rotated.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=#808080:s=128x64:r=25:d=0.4",
            "-vf",
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-metadata:s:v:0",
            "rotate=90",
            "-y",
            str(tagged),
        ],
        capture_output=True,
        check=True,
    )
    meta = probe_color(tagged)
    assert meta.rotation == 90
    assert (meta.width, meta.height) == (64, 128)
    assert meta.tags["rotate"] == "90"


@needs_ffmpeg
def test_probe_carries_video_stream_index_and_every_audio_stream(tmp_path: Path) -> None:
    """The probed picture index and each audio stream survive the probe.

    The fixture orders streams audio, video, audio (absolute indexes 0,
    1, 2): the probe must report picture stream 1 so encode and
    measurement map that stream instead of assuming stream 0, and the
    audio listing must carry both streams with their own codecs so the
    encode can decide copy-or-AAC per stream.
    """
    path = tmp_path / "streams.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:d=0.4",
            "-f",
            "lavfi",
            "-i",
            "color=c=#808080:s=64x64:r=25:d=0.4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=880:sample_rate=48000:d=0.4",
            "-map",
            "0:a",
            "-map",
            "1:v:0",
            "-map",
            "2:a",
            "-c:a:0",
            "aac",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a:1",
            "pcm_s16le",
            "-y",
            str(path),
        ],
        capture_output=True,
        check=True,
    )
    assert probe_color(path).video_stream_index == 1
    assert audio_streams(path) == [(0, "aac"), (2, "pcm_s16le")]
    # Measurement at the carried index reads the video stream, not the
    # audio stream that happens to sit at stream 0.
    stats = measure_region(path, 0.1, (16, 16, 32, 32), 8, video_stream_index=1)
    assert stats.yavg == pytest.approx(126, abs=6)


@needs_ffmpeg
def test_video_frame_timestamps_stay_on_actual_video_frames(tmp_path: Path) -> None:
    """Sample timestamps come from video frames, never container length.

    A one-frame video with a two-second audio track samples its single
    frame once; a ten-frame video samples frames 1, 4 and 8 of 25 fps
    instead of fractions of the longer container duration.
    """
    one_frame = tmp_path / "one-frame.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=#101010:s=64x64:r=25:d=0.04",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:d=2",
            "-map",
            "0:v:0",
            "-map",
            "1:a",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-y",
            str(one_frame),
        ],
        capture_output=True,
        check=True,
    )
    assert video_frame_timestamps(one_frame, (0.1, 0.5, 0.9)) == [pytest.approx(0.0)]

    ten_frames = tmp_path / "ten-frames.mkv"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=#101010:s=64x64:r=25:d=0.4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:d=2",
            "-map",
            "0:v:0",
            "-map",
            "1:a",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-y",
            str(ten_frames),
        ],
        capture_output=True,
        check=True,
    )
    timestamps = video_frame_timestamps(ten_frames, (0.1, 0.5, 0.9))
    assert timestamps == [pytest.approx(0.04), pytest.approx(0.16), pytest.approx(0.32)]


def test_four_k_thread_rule_judges_display_dimensions() -> None:
    """The 2-thread 4K rule reads display dims, matching the encode.

    A quarter-turn QHD frame displays as 1440x2560 (height over the
    2160 line) even though its coded landscape form reads 2560x1440.
    """
    display = replace(_metadata("bt709", {}), width=1440, height=2560)
    coded = replace(_metadata("bt709", {}), width=2560, height=1440)
    assert _is_four_k(display) is True
    assert _is_four_k(coded) is False
