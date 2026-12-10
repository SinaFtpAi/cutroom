"""Tests for the grade bridge operation (task P4.05).

Synthetic clips are generated with ffmpeg in a pytest temp directory:
a saturated-red Rec.709 clip for the look stage, an HLG-tagged clip
for the technical base LUT, an Apple Log tagged clip for the AgX
path, and an untagged clip for the auto-detect failure.
"""

import io
import itertools
import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from grade.cutroom_node import GradeRequest, grade_handler, main
from grade.probe import measure_region, probe_color
from pydantic import ValidationError

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]

needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="needs FFmpeg and FFprobe",
)


def _run_ffmpeg(args: list[str]) -> None:
    """Run one ffmpeg fixture command, failing the test loudly on error.

    Args:
        args: ffmpeg arguments without the executable.
    """
    result = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args], capture_output=True)
    assert result.returncode == 0, result.stderr.decode("utf-8", "replace")


def _clip(directory: Path, name: str, color: str, vf: str = "", pix_fmt: str = "yuv420p",
          extra: list[str] | None = None, audio: bool = False) -> Path:
    """Generate one small solid-colour clip.

    Args:
        directory: Temp directory holding the clip.
        name: Output file name.
        color: lavfi colour, such as ``red``.
        vf: Extra video filter chain before encoding.
        pix_fmt: Pixel format of the encoded clip.
        extra: Extra ffmpeg output arguments (metadata tags).
        audio: Attach a 440 Hz sine tone when true.

    Returns:
        Path of the generated clip.
    """
    path = directory / name
    args = ["-f", "lavfi", "-i", f"color=c={color}:s=64x64:r=25:d=0.4"]
    if audio:
        args += ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=0.4"]
    chain = vf
    if chain:
        args += ["-vf", chain]
    codec = "libx264" if pix_fmt == "yuv420p" else "ffv1"
    args += ["-c:v", codec, "-pix_fmt", pix_fmt]
    if audio:
        args += ["-c:a", "aac", "-shortest"]
    args += list(extra or [])
    args += ["-y", str(path)]
    _run_ffmpeg(args)
    return path


@pytest.fixture()
def clips(tmp_path: Path) -> dict[str, Path]:
    """Generate the grade fixture clips.

    Args:
        tmp_path: Pytest temp directory for the clips.

    Returns:
        Mapping of clip kind to path.
    """
    tags709 = "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv"
    return {
        "red709": _clip(tmp_path, "red.mp4", "red", tags709),
        "grey709": _clip(tmp_path, "grey.mp4", "#808080", tags709),
        "dark709": _clip(tmp_path, "dark.mp4", "#101010", tags709),
        "hlg": _clip(
            tmp_path, "hlg.mkv", "#808080",
            "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv",
            pix_fmt="yuv420p10le",
        ),
        "apple": _clip(
            tmp_path, "apple.mkv", "#808080", "", pix_fmt="yuv420p10le",
            extra=["-metadata:s:v:0", "com.apple.proapps.imageFormat=Apple Log"],
        ),
        "plain": _clip(tmp_path, "plain.mp4", "#808080"),
        "hlg_red": _clip(
            tmp_path, "hlg_red.mkv", "red",
            "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv",
            pix_fmt="yuv420p10le",
        ),
        "apple_red": _clip(
            tmp_path, "apple_red.mkv", "red", "", pix_fmt="yuv420p10le",
            extra=["-metadata:s:v:0", "com.apple.proapps.imageFormat=Apple Log"],
        ),
        "slog709": _clip(
            tmp_path, "slog.mkv", "#808080", tags709,
            extra=["-metadata:s:v:0", "camera=S-Log3"],
        ),
    }


def _request(tmp_path: Path, video_name: str, video_path: Path, params: dict[str, Any],
             extra_inputs: dict[str, str] | None = None) -> BridgeRequest:
    """Build one grade bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        video_name: Bridge input name for the video.
        video_path: Path of the clip to grade.
        params: Grade params as a plain dict.
        extra_inputs: Optional extra bridge inputs, such as a matte.

    Returns:
        The bridge request.
    """
    inputs = {video_name: str(video_path)}
    inputs.update(extra_inputs or {})
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="grade",
        params=params,
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _mean_rgb(path: Path) -> tuple[float, float, float]:
    """Read the mean RGB of the first frame of a clip via signalstats-free decode.

    Args:
        path: Clip to measure.

    Returns:
        Mean (r, g, b) each in 0..255.
    """
    raw = subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-ss", "0.1", "-i", str(path),
            "-vf", "crop=32:32:16:16,format=rgb24",
            "-frames:v", "1", "-f", "rawvideo", "-",
        ],
        capture_output=True, check=True,
    ).stdout
    values = [raw[i] for i in range(0, len(raw), 3)]
    greens = [raw[i] for i in range(1, len(raw), 3)]
    blues = [raw[i] for i in range(2, len(raw), 3)]
    return (sum(values) / len(values), sum(greens) / len(greens), sum(blues) / len(blues))


def _frame_count(path: Path) -> int:
    """Count decoded video frames with ffprobe.

    Args:
        path: Clip to count.

    Returns:
        Number of frames.
    """
    result = subprocess.run(
        [
            "ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
            "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(path),
        ],
        capture_output=True, text=True, check=True,
    )
    return int(result.stdout.strip())


@needs_ffmpeg
def test_grade_rec709_saturation_zero_desaturates(tmp_path: Path, clips: dict[str, Path]) -> None:
    """Rec.709 saturation 0 turns saturated red into luma grey.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["red709"], {"saturation": 0.0})

    result = grade_handler(GradeRequest(saturation=0.0), request)

    out_path = Path(result.outputs["graded"])
    assert out_path == tmp_path / "out" / "graded.mp4"
    assert not (tmp_path / "tmp" / "graded.mp4").exists()
    red, green, blue = _mean_rgb(out_path)
    assert abs(red - green) < 4
    assert abs(green - blue) < 4
    # Desaturated red lands at its luma level, not merely at some
    # equal-channel grey: the graded centre measures limited-range
    # Y about 76 of 255 for this tagged red fixture (the exact
    # 0.2126 coefficient is pinned at unit level in test_lut.py).
    stats = measure_region(out_path, 0.2, (16, 16, 32, 32), 8)
    assert stats.yavg == pytest.approx(76, abs=6)
    assert _frame_count(out_path) == 10
    meta = probe_color(out_path)
    assert meta.color_transfer == "bt709"
    assert meta.color_range == "tv"


@needs_ffmpeg
def test_grade_rec709_neutral_keeps_colour(tmp_path: Path, clips: dict[str, Path]) -> None:
    """A neutral Rec.709 grade keeps saturated red red.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["red709"], {})
    result = grade_handler(GradeRequest(), request)
    red, green, _blue = _mean_rgb(Path(result.outputs["graded"]))
    assert red > 180
    assert green < 110


@needs_ffmpeg
def test_grade_hlg_exposure_lifts_output(tmp_path: Path, clips: dict[str, Path]) -> None:
    """HLG exposure +2 stops grades brighter than 0 stops.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    def graded_mean(stops: float, label: str) -> float:
        """Grade the HLG clip at one exposure and read its mean luma.

        Args:
            stops: Exposure stops for the technical LUT.
            label: Subdirectory name keeping the two runs apart.

        Returns:
            Mean YAVG of the graded clip centre.
        """
        sub = tmp_path / label
        request = _request(sub, "video", clips["hlg"], {"exposureStops": stops})
        result = grade_handler(GradeRequest(exposure_stops=stops), request)
        out_path = Path(result.outputs["graded"])
        stats = measure_region(out_path, 0.2, (16, 16, 32, 32), 10)
        return stats.yavg

    assert graded_mean(2.0, "up") > graded_mean(0.0, "flat") + 20
    meta = probe_color(clips["hlg"])
    assert meta.color_transfer == "arib-std-b67"


@needs_ffmpeg
def test_grade_apple_log_agx_lifts_mid_grey(tmp_path: Path, clips: dict[str, Path]) -> None:
    """Apple Log at +2 stops through AgX lands brighter than the raw grey.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["apple"], {"exposureStops": 2.0})
    result = grade_handler(GradeRequest(exposure_stops=2.0), request)
    red, green, blue = _mean_rgb(Path(result.outputs["graded"]))
    # Raw #808080 Apple Log code linearises dark; +2 stops through AgX
    # must still land in the upper half, roughly neutral grey.
    assert red > 110
    assert abs(red - blue) < 12
    assert abs(green - blue) < 12


@needs_ffmpeg
def test_grade_hlg_saturated_red_stays_red(tmp_path: Path, clips: dict[str, Path]) -> None:
    """An HLG saturated-red clip grades red-dominant through the technical base.

    Grey HLG fixtures cannot catch a permuted BT.2020-to-709 matrix
    row; saturated red must keep R far above G and B.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["hlg_red"], {})
    result = grade_handler(GradeRequest(), request)
    red, green, blue = _mean_rgb(Path(result.outputs["graded"]))
    assert red > 150
    assert green < 100
    assert blue < 100
    assert red - green > 80


@needs_ffmpeg
def test_grade_apple_log_saturated_red_stays_red(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """An Apple Log saturated-red clip stays red-dominant through AgX.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["apple_red"], {"exposureStops": 1.0})
    result = grade_handler(GradeRequest(exposure_stops=1.0), request)
    red, green, blue = _mean_rgb(Path(result.outputs["graded"]))
    assert red > green + 25
    assert red > blue + 25


@needs_ffmpeg
def test_grade_slog_tagged_bt709_auto_is_cr_e3401(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """Auto on a bt709 S-Log-tagged clip is CR-E3401, never a silent Rec.709 grade.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["slog709"], {})
    result = grade_handler(GradeRequest(), request)
    assert result.outputs == {}
    assert [f.code for f in result.findings] == ["CR-E3401"]


@needs_ffmpeg
def test_grade_empty_matte_falls_back_to_centre_box(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """An all-black matte falls back to the centre box instead of crashing.

    The dark clip centre is below the preset skin minimum, so the
    fallback still reports CR-W3401 and the graded file lands under
    its final name.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    matte = tmp_path / "empty-matte.mkv"
    _run_ffmpeg([
        "-f", "lavfi", "-i", "color=c=black:s=64x64:r=25:d=0.4",
        "-c:v", "ffv1", "-pix_fmt", "gray", "-y", str(matte),
    ])
    request = _request(
        tmp_path, "video", clips["dark709"], {}, extra_inputs={"matte": str(matte)}
    )
    result = grade_handler(GradeRequest(), request)
    assert Path(result.outputs["graded"]).is_file()
    assert [f.code for f in result.findings] == ["CR-W3401"] * 3


@needs_ffmpeg
def test_grade_apple_log_denoise_calms_temporal_noise(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """Denoise on the Apple Log path reduces frame-to-frame noise.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    noisy = tmp_path / "noisy.mkv"
    _run_ffmpeg([
        "-f", "lavfi", "-i", "color=c=#808080:s=64x64:r=25:d=0.4",
        "-vf", "noise=alls=40:allf=t",
        "-c:v", "ffv1", "-pix_fmt", "yuv420p10le",
        "-metadata:s:v:0", "com.apple.proapps.imageFormat=Apple Log",
        "-y", str(noisy),
    ])

    def temporal_jitter(path: Path) -> float:
        """Mean absolute centre-luma change between consecutive frames.

        Args:
            path: Clip to measure.

        Returns:
            Mean absolute YAVG delta over the clip.
        """
        values = [
            measure_region(path, t, (16, 16, 32, 32), 10).yavg
            for t in (0.08, 0.16, 0.24, 0.32)
        ]
        return sum(abs(b - a) for a, b in itertools.pairwise(values)) / (len(values) - 1)

    plain = _request(tmp_path / "plain", "video", noisy, {"denoise": "off"})
    denied = grade_handler(GradeRequest(denoise="off"), plain)
    smoothed = _request(tmp_path / "smooth", "video", noisy, {"denoise": "on"})
    allowed = grade_handler(GradeRequest(denoise="on"), smoothed)
    allowed_jitter = temporal_jitter(Path(allowed.outputs["graded"]))
    denied_jitter = temporal_jitter(Path(denied.outputs["graded"]))
    assert allowed_jitter < denied_jitter


@needs_ffmpeg
def test_grade_skin_check_flags_dark_face(tmp_path: Path, clips: dict[str, Path]) -> None:
    """A graded clip outside the preset skin range flags CR-W3401.

    The dark clip luma (about 0.12) sits below the narrowed preset
    minimum of 0.3, so the finding reports the measured luma and the
    range it missed.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(
        tmp_path, "video", clips["dark709"], {"skinLumaMin": 0.3, "skinLumaMax": 0.75}
    )
    result = grade_handler(GradeRequest(skin_luma_min=0.3), request)
    assert result.findings, "expected a skin finding"
    finding = result.findings[0]
    assert finding.code == "CR-W3401"
    assert finding.severity.value == "warning"
    assert finding.data is not None
    assert finding.data["skinLuma"] < 0.3
    assert finding.data["skinLumaMin"] == pytest.approx(0.3)
    assert finding.data["skinLumaMax"] == pytest.approx(0.75)


@needs_ffmpeg
def test_grade_skin_check_passes_mid_grey(tmp_path: Path, clips: dict[str, Path]) -> None:
    """Mid grey skin luma passes the default range without findings.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["grey709"], {})
    result = grade_handler(GradeRequest(), request)
    assert result.findings == []


@needs_ffmpeg
def test_grade_skin_region_from_matte(tmp_path: Path, clips: dict[str, Path]) -> None:
    """With a matte input the skin region comes from the matte head box.

    The clip is black with one bright square upper right; the matte
    marks the same square, so the measured skin luma is bright while
    the centre box would read black.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    tagged = "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv"
    face = _clip(
        tmp_path, "face.mp4", "black",
        f"drawbox=x=42:y=4:w=18:h=24:color=#e0e0e0:t=fill,{tagged}",
    )
    matte = tmp_path / "matte.mkv"
    _run_ffmpeg([
        "-f", "lavfi", "-i", "color=c=black:s=64x64:r=25:d=0.4",
        "-vf", "drawbox=x=42:y=4:w=18:h=24:color=white:t=fill",
        "-c:v", "ffv1", "-pix_fmt", "gray", "-y", str(matte),
    ])
    request = _request(
        tmp_path, "video", face, {"skinLumaMax": 0.5}, extra_inputs={"matte": str(matte)},
    )
    result = grade_handler(GradeRequest(skin_luma_max=0.5), request)
    # One finding per sampled timestamp (10/50/90 percent), all bright.
    assert [f.code for f in result.findings] == ["CR-W3401"] * 3
    assert result.findings[0].data is not None
    assert result.findings[0].data["skinLuma"] > 0.5


@needs_ffmpeg
def test_grade_untagged_auto_fails_but_explicit_rec709_works(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """Auto on an untagged clip is CR-E3401; explicit rec709 grades it.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path / "auto", "video", clips["plain"], {})
    result = grade_handler(GradeRequest(), request)
    assert result.outputs == {}
    assert [f.code for f in result.findings] == ["CR-E3401"]

    explicit = _request(tmp_path / "explicit", "video", clips["plain"], {"input": "rec709"})
    ok = grade_handler(GradeRequest(input="rec709"), explicit)
    assert Path(ok.outputs["graded"]).is_file()


@needs_ffmpeg
def test_grade_missing_preset_lut_is_a_clear_error(tmp_path: Path, clips: dict[str, Path]) -> None:
    """A preset LUT path that does not exist reports CR-E3402.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    missing = str(tmp_path / "nope.cube")
    request = _request(tmp_path, "video", clips["grey709"], {"lut": missing})
    result = grade_handler(GradeRequest(lut=missing), request)
    assert [f.code for f in result.findings] == ["CR-E3402"]


@needs_ffmpeg
def test_grade_unknown_look_name_is_a_clear_error(tmp_path: Path, clips: dict[str, Path]) -> None:
    """A named look with no built-in definition reports CR-E3403.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["grey709"], {"look": "teal_orange"})
    result = grade_handler(GradeRequest(look="teal_orange"), request)
    assert [f.code for f in result.findings] == ["CR-E3403"]


def test_grade_handler_without_video_input_raises(tmp_path: Path) -> None:
    """A request without the video input is a clear handler error.

    Args:
        tmp_path: Pytest temp directory.
    """
    request = _request(tmp_path, "other", tmp_path / "x.mp4", {})
    with pytest.raises(ValueError, match="video"):
        grade_handler(GradeRequest(), request)


def test_grade_request_rejects_inverted_skin_range() -> None:
    """SkinLumaMin above skinLumaMax fails params validation."""
    with pytest.raises(ValidationError):
        GradeRequest(skin_luma_min=0.8, skin_luma_max=0.2)


def test_grade_request_rejects_out_of_bounds_skin_region() -> None:
    """A skin region spilling outside the frame fails validation."""
    with pytest.raises(ValidationError):
        GradeRequest.model_validate(
            {"skinRegion": {"x": 0.8, "y": 0.0, "width": 0.5, "height": 0.5}}
        )


def test_grade_request_defaults_are_neutral() -> None:
    """Defaults: auto input, no LUT or look, skin check on, neutral look."""
    params = GradeRequest()
    assert params.input == "auto"
    assert params.lut is None
    assert params.look is None
    assert params.skin_check is True
    assert params.saturation == 1.0
    assert params.s_curve_gain == 1.0
    assert params.warm_skin == 0.0
    assert params.exposure_stops == 0.0
    assert params.denoise == "auto"
    assert params.skin_region is None


@needs_ffmpeg
def test_run_grade_round_trips_one_request_to_one_response(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """Dispatching one stdin request writes one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["grey709"], {})
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("grade", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"graded": str(tmp_path / "out" / "graded.mp4")}


@needs_ffmpeg
def test_run_grade_unknown_colour_returns_one_error_finding(
    tmp_path: Path, clips: dict[str, Path]
) -> None:
    """An undetectable input colour returns exit 1 with CR-E3401.

    Args:
        tmp_path: Pytest temp directory.
        clips: The generated fixture clips.
    """
    request = _request(tmp_path, "video", clips["plain"], {})
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("grade", stdin=stdin, stdout=stdout)

    assert code == 1
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is False
    assert [finding.code for finding in response.findings] == ["CR-E3401"]
    payload: Any = json.loads(stdout.getvalue())
    assert isinstance(payload, dict)


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and nothing on stdout.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    assert main([]) == 2
    assert capsys.readouterr().out == ""
