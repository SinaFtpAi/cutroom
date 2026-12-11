"""Tests for the export_qa bridge tool (task P3.09).

The checks run against canned ffprobe/ffmpeg output through the same
command-runner seam the Studio tool uses, so no media program starts:
a passing delivery profile, a wrong-size refusal, a loudness refusal
and the missing-input refusals. One dispatch round trip pins the
frozen bridge shape (architecture section 6).
"""

import io
import json
import subprocess
from pathlib import Path

import pytest
from cutroom_py.node import run
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse

from export_qa.checks import Check, CommandRunner, ExportTarget, run_export_checks
from export_qa.cutroom_node import ExportQaRequest, export_qa_handler

PROBE_OK = """{
  "streams": [
    {
      "codec_type": "video",
      "codec_name": "h264",
      "width": 320,
      "height": 240,
      "avg_frame_rate": "30/1",
      "pix_fmt": "yuv420p",
      "color_primaries": "bt709",
      "color_transfer": "bt709",
      "color_space": "bt709",
      "color_range": "tv"
    },
    {
      "codec_type": "audio",
      "codec_name": "aac",
      "sample_rate": "48000",
      "channels": 2
    }
  ],
  "format": {"duration": "2.000", "format_name": "mov,mp4"}
}"""

EBUR128_OK = (
    "[Parsed_ebur128_0 @ 0x0] Integrated loudness:\n"
    "    I:         -14.2 LUFS\n"
    "  True peak:\n"
    "    Peak:       -1.8 dBFS\n"
)

EBUR128_QUIET = (
    "[Parsed_ebur128_0 @ 0x0] Integrated loudness:\n"
    "    I:         -20.0 LUFS\n"
    "  True peak:\n"
    "    Peak:       -1.8 dBFS\n"
)


def _fake_runner(probe_json: str = PROBE_OK, loudness_stderr: str = EBUR128_OK) -> CommandRunner:
    """Build a runner answering ffprobe and ffmpeg from canned text.

    Args:
        probe_json: JSON the fake ffprobe prints.
        loudness_stderr: Stderr the fake ffmpeg loudness scan prints.

    Returns:
        A callable with the command-runner shape the checks expect.
    """

    def runner(command: list[str]) -> subprocess.CompletedProcess[str]:
        if command[0] == "ffprobe":
            return subprocess.CompletedProcess(command, 0, stdout=probe_json, stderr="")
        if "ebur128" in " ".join(command):
            return subprocess.CompletedProcess(command, 0, stdout="", stderr=loudness_stderr)
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    return runner


def _target() -> ExportTarget:
    """Build the small delivery profile the canned probe matches."""
    return ExportTarget(width=320, height=240, fps=30.0, loudness=-14.0)


def _request(tmp_path: Path, video: Path | None) -> BridgeRequest:
    """Build one bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        video: Video file to check, or None for a missing input.

    Returns:
        The bridge request naming the ``check`` operation.
    """
    inputs = {} if video is None else {"video": str(video)}
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="check",
        params={"width": 320, "height": 240, "fps": 30.0, "loudness": -14.0},
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def test_checks_pass_for_the_matched_profile(tmp_path: Path) -> None:
    """Every check passes when the probe matches the target profile.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    checks = run_export_checks(video, _target(), _fake_runner())
    assert checks
    assert all(check.ok for check in checks)


def test_checks_flag_a_wrong_resolution(tmp_path: Path) -> None:
    """A 640x480 probe against a 320x240 target fails the size check.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    checks = run_export_checks(
        video, _target(), _fake_runner(probe_json=PROBE_OK.replace("320", "640"))
    )
    resolution = next(check for check in checks if check.name == "resolution")
    assert resolution.ok is False


def test_handler_reports_qa_findings_and_writes_the_report(tmp_path: Path) -> None:
    """A loudness miss becomes a CR-E7005 finding plus a report file.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    params = ExportQaRequest(width=320, height=240, fps=30.0, loudness=-14.0)
    result = export_qa_handler(
        params, _request(tmp_path, video), runner=_fake_runner(loudness_stderr=EBUR128_QUIET)
    )
    assert [finding.code for finding in result.findings] == ["CR-E7005"]
    report = json.loads(Path(result.outputs["report"]).read_text(encoding="utf-8"))
    assert report["ok"] is False
    assert report["errors"] == ["loudness"]


def test_handler_refuses_a_missing_video_input(tmp_path: Path) -> None:
    """No video input is a CR-E7000 refusal, not a crash.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    params = ExportQaRequest(width=320, height=240)
    result = export_qa_handler(params, _request(tmp_path, None), runner=_fake_runner())
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E7000"]


def test_run_check_round_trips_one_request_to_one_response(tmp_path: Path) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    The round trip checks a real two-second synthetic clip (moving
    test pattern plus sine tone, so the black/freeze head-tail scans
    stay clean) with wide loudness tolerances in the params, because
    the dispatcher's job here is the envelope shape, not the gate
    values - those are pinned by the fake-runner tests above.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    video = tmp_path / "final.mp4"
    generated = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=320x240:rate=30:duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=2",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-vf",
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-colorspace",
            "bt709",
            "-color_range",
            "tv",
            "-c:a",
            "aac",
            "-ac",
            "2",
            str(video),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert generated.returncode == 0, generated.stderr
    base_request = _request(tmp_path, video)
    request = base_request.model_copy(
        update={
            "params": {
                "width": 320,
                "height": 240,
                "fps": 30.0,
                "loudness": -14.0,
                "loudnessTolerance": 40.0,
                "truePeakMaxDb": 0.0,
            }
        }
    )
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("check", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"report": str(tmp_path / "out" / "export-qa-report.json")}
    assert (tmp_path / "out" / "export-qa-report.json").is_file()


def test_request_accepts_ts_shaped_integer_tokens() -> None:
    """Integral fps/loudness arrive as JSON integers from TypeScript.

    The compiler emits ``30`` and ``-14`` (not ``30.0``) when the
    values are whole; the strict pydantic models must still accept
    that wire shape (fix round, finding 18).
    """
    request = ExportQaRequest.model_validate_json(
        '{"fps": 30, "loudness": -14, "loudnessTolerance": 1, "truePeakMaxDb": -1}'
    )
    assert request.fps == 30.0
    assert isinstance(request.fps, float)
    assert request.loudness == -14.0
    assert isinstance(request.loudness, float)


def test_checks_judge_every_stream_not_only_the_first(tmp_path: Path) -> None:
    """A second wrong video or audio stream fails its stream check.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    payload = json.loads(PROBE_OK)
    payload["streams"].append(
        {
            "codec_type": "video",
            "codec_name": "vp9",
            "width": 320,
            "height": 240,
            "avg_frame_rate": "30/1",
            "pix_fmt": "yuv420p",
            "color_primaries": "bt709",
            "color_transfer": "bt709",
            "color_space": "bt709",
            "color_range": "tv",
        }
    )
    payload["streams"].append(
        {"codec_type": "audio", "codec_name": "aac", "sample_rate": "44100", "channels": 2}
    )
    checks = run_export_checks(
        video, _target(), _fake_runner(probe_json=json.dumps(payload))
    )
    by_name = {check.name: check for check in checks}
    assert by_name["video_stream"].ok is False
    assert by_name["video_codec"].ok is False
    assert by_name["audio_stream"].ok is False
    assert by_name["audio_sample_rate"].ok is False


def test_checks_report_loudness_failures_without_audio(tmp_path: Path) -> None:
    """A silent file fails loudness and true peak instead of omitting them.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    payload = json.loads(PROBE_OK)
    payload["streams"] = [
        stream for stream in payload["streams"] if stream["codec_type"] != "audio"
    ]
    checks = run_export_checks(
        video, _target(), _fake_runner(probe_json=json.dumps(payload))
    )
    by_name = {check.name: check for check in checks}
    assert by_name["audio_stream"].ok is False
    assert by_name["loudness"].ok is False
    assert by_name["true_peak"].ok is False


def test_head_tail_scan_only_decodes_the_two_windows(tmp_path: Path) -> None:
    """The black/freeze scan seeks and caps instead of decoding all.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    commands: list[list[str]] = []
    base_runner = _fake_runner()

    def recording_runner(command: list[str]) -> subprocess.CompletedProcess[str]:
        commands.append(command)
        return base_runner(command)

    run_export_checks(video, _target(), recording_runner)
    scans = [command for command in commands if "blackdetect" in " ".join(command)]
    assert len(scans) == 2
    assert all("-t" in command for command in scans)
    assert any("-ss" in command for command in scans)


def test_handler_refuses_loudly_on_an_unmapped_failed_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unmapped failed check becomes CR-E2001, never a guessed code.

    Args:
        tmp_path: Pytest temp directory for the request folders.
        monkeypatch: Pytest monkeypatch fixture.
    """
    monkeypatch.setattr(
        "export_qa.cutroom_node.run_export_checks",
        lambda path, target, runner=None: [Check("bogus_check", ok=False, detail="nope")],
    )
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    params = ExportQaRequest(width=320, height=240)
    result = export_qa_handler(params, _request(tmp_path, video), runner=_fake_runner())
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2001"]
    assert result.findings[0].data == {"unmappedChecks": ["bogus_check"]}
