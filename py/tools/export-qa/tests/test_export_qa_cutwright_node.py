"""Tests for the export_qa bridge tool (task P3.09).

The checks run against canned ffprobe/ffmpeg output through the same
command-runner seam the Studio tool uses, so no media program starts:
a passing delivery profile, a wrong-size refusal, a loudness refusal
and the missing-input refusals. One dispatch round trip pins the
frozen bridge shape (architecture section 6).
"""

import contextlib
import io
import json
import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest
from cutwright_py.node import node, registered_nodes, run
from cutwright_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse

from export_qa.checks import Check, CommandRunner, ExportTarget, run_export_checks
from export_qa.cutwright_node import (
    TOOL_VERSION,
    ExportQaRequest,
    ExportQaResponse,
    export_qa_handler,
)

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


@pytest.fixture
def export_qa_check_registered() -> Iterator[None]:
    """Register export-qa's ``check`` handler for one test, then restore.

    The bridge registry is process-wide and keyed by operation name.
    Each tool runs in its own process in production, but one pytest
    process collects every tool, and the grade tool registers its own
    ``check`` operation too, so the last import would otherwise win.

    Yields:
        Nothing; the export-qa handler is registered while the test runs.
    """
    previous = registered_nodes().get("check")
    node("check", ExportQaRequest, ExportQaResponse, tool_version=TOOL_VERSION)(export_qa_handler)
    try:
        yield
    finally:
        if previous is not None:
            node(
                previous.operation,
                previous.request_model,
                previous.response_model,
                tool_version=previous.tool_version,
            )(previous.handler)


@pytest.mark.usefixtures("export_qa_check_registered")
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
    checks = run_export_checks(video, _target(), _fake_runner(probe_json=json.dumps(payload)))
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
    checks = run_export_checks(video, _target(), _fake_runner(probe_json=json.dumps(payload)))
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
        "export_qa.cutwright_node.run_export_checks",
        lambda path, target, runner=None: [Check("bogus_check", ok=False, detail="nope")],
    )
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    params = ExportQaRequest(width=320, height=240)
    result = export_qa_handler(params, _request(tmp_path, video), runner=_fake_runner())
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2001"]
    assert result.findings[0].data == {"unmappedChecks": ["bogus_check"]}


def _run_ffmpeg(args: list[str]) -> subprocess.CompletedProcess[str]:
    """Run one real ffmpeg fixture command, asserting success."""
    result = subprocess.run(args, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr
    return result


def test_freeze_start_without_end_closes_at_the_window_end(tmp_path: Path) -> None:
    """A freeze_start with no freeze_end (EOF) still fails the tail.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")

    def runner(command: list[str]) -> subprocess.CompletedProcess[str]:
        if command[0] == "ffprobe":
            return subprocess.CompletedProcess(command, 0, stdout=PROBE_OK, stderr="")
        joined = " ".join(command)
        if "ebur128" in joined:
            return subprocess.CompletedProcess(command, 0, stdout="", stderr=EBUR128_OK)
        if "-ss" in command:
            return subprocess.CompletedProcess(
                command, 0, stdout="", stderr="[lavfi] freeze_start: 0.10\n"
            )
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    checks = run_export_checks(video, _target(), runner)
    by_name = {check.name: check for check in checks}
    assert by_name["head_tail_freeze"].ok is False
    assert "last" in by_name["head_tail_freeze"].detail


def test_non_square_sample_aspect_ratio_fails_the_geometry_gate(tmp_path: Path) -> None:
    """SAR 4:3 fails sample_aspect_ratio even at the right coded size.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    payload = json.loads(PROBE_OK)
    payload["streams"][0]["sample_aspect_ratio"] = "4:3"
    checks = run_export_checks(video, _target(), _fake_runner(probe_json=json.dumps(payload)))
    by_name = {check.name: check for check in checks}
    assert by_name["sample_aspect_ratio"].ok is False
    assert "4:3" in by_name["sample_aspect_ratio"].detail


def test_attached_pic_is_not_counted_and_the_real_stream_index_is_scanned(
    tmp_path: Path,
) -> None:
    """Cover art neither fails video_stream nor gets scanned as picture.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    video.write_bytes(b"fake")
    payload = json.loads(PROBE_OK)
    real_video = payload["streams"][0]
    real_video["index"] = 1
    cover_art = {
        "index": 0,
        "codec_type": "video",
        "codec_name": "mjpeg",
        "width": 640,
        "height": 640,
        "disposition": {"attached_pic": 1},
    }
    payload["streams"] = [cover_art, real_video, payload["streams"][1]]
    commands: list[list[str]] = []
    base_runner = _fake_runner(probe_json=json.dumps(payload))

    def recording_runner(command: list[str]) -> subprocess.CompletedProcess[str]:
        commands.append(command)
        return base_runner(command)

    checks = run_export_checks(video, _target(), recording_runner)
    by_name = {check.name: check for check in checks}
    assert by_name["video_stream"].ok is True
    assert by_name["resolution"].ok is True
    scans = [command for command in commands if "blackdetect" in " ".join(command)]
    assert scans
    assert all("0:1" in command for command in scans)


def test_decode_scans_cap_threads_before_the_input(tmp_path: Path) -> None:
    """Head/tail and loudness scans pass -threads 2 before -i.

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
    ffmpeg_commands = [command for command in commands if command[0] == "ffmpeg"]
    assert ffmpeg_commands
    for command in ffmpeg_commands:
        assert command.index("-threads") < command.index("-i")
        assert command[command.index("-threads") + 1] == "2"


def test_real_video_frozen_through_eof_fails_the_tail_gate(tmp_path: Path) -> None:
    """A still last second fails head_tail_freeze on the real decoders.

    Args:
        tmp_path: Pytest temp directory holding the fake final.
    """
    video = tmp_path / "final.mp4"
    _run_ffmpeg(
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
            "testsrc=size=320x240:rate=30:duration=1.5",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:size=320x240:rate=30:duration=1.5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=3",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0[vout]",
            "-map",
            "[vout]",
            "-map",
            "2:a",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(video),
        ]
    )
    target = ExportTarget(
        width=320,
        height=240,
        fps=30.0,
        loudness=-14.0,
        loudness_tolerance=40.0,
        true_peak_max=0.0,
        head_tail_seconds=1.0,
    )
    checks = run_export_checks(video, target)
    by_name = {check.name: check for check in checks}
    assert by_name["head_tail_freeze"].ok is False
    assert "last" in by_name["head_tail_freeze"].detail


def test_real_rotated_and_cover_art_files_judge_display_geometry(tmp_path: Path) -> None:
    """Rotation swaps displayed size; cover art does not add a stream.

    Args:
        tmp_path: Pytest temp directory holding the fake finals.
    """
    plain = tmp_path / "plain.mp4"
    _run_ffmpeg(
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
            "testsrc=size=320x240:rate=30:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=1",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(plain),
        ]
    )
    rotated = tmp_path / "rotated.mp4"
    _run_ffmpeg(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-display_rotation:v",
            "90",
            "-i",
            str(plain),
            "-c",
            "copy",
            str(rotated),
        ]
    )
    target = ExportTarget(
        width=320,
        height=240,
        fps=30.0,
        loudness=-14.0,
        loudness_tolerance=40.0,
        true_peak_max=0.0,
    )
    rotated_checks = {c.name: c for c in run_export_checks(rotated, target)}
    assert rotated_checks["resolution"].ok is False
    assert "rotation 90" in rotated_checks["resolution"].detail

    covered = tmp_path / "covered.mp4"
    _run_ffmpeg(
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
            "testsrc=size=320x240:rate=30:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=1",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:size=320x320:duration=0.04",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:v",
            "-c:v:0",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-c:v:1",
            "mjpeg",
            "-disposition:v:1",
            "attached_pic",
            str(covered),
        ]
    )
    covered_checks = {c.name: c for c in run_export_checks(covered, target)}
    assert covered_checks["video_stream"].ok is True
    assert covered_checks["resolution"].ok is True

    stretched = tmp_path / "stretched.mp4"
    _run_ffmpeg(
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
            "testsrc=size=320x240:rate=30:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=1",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-vf",
            "setsar=4:3",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(stretched),
        ]
    )
    stretched_checks = {c.name: c for c in run_export_checks(stretched, target)}
    assert stretched_checks["sample_aspect_ratio"].ok is False


def test_run_command_cancellation_kills_the_child_process_group(tmp_path: Path) -> None:
    """SIGTERM to the tool kills its media child and grandchildren.

    Args:
        tmp_path: Pytest temp directory for the helper script and pid.
    """
    import os
    import signal as signal_module
    import time

    pid_path = tmp_path / "grandchild.pid"
    sleeper = (
        "import subprocess, sys, time\n"
        "grandchild = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        f"open({str(pid_path)!r}, 'w').write(str(grandchild.pid))\n"
        "time.sleep(60)\n"
    )
    helper = tmp_path / "helper.py"
    helper.write_text(
        "import sys\n"
        "sys.path.insert(0, 'py/tools/export-qa/src')\n"
        "from export_qa.checks import _run_command\n"
        f"_run_command([sys.executable, '-c', {sleeper!r}])\n",
        encoding="utf-8",
    )
    repo_root = Path(__file__).resolve().parents[4]
    # The helper resolves its import from the repo checkout layout when
    # run under uv; fall back to the installed package otherwise.
    helper_process = subprocess.Popen(
        [sys_executable(), str(helper)],
        cwd=str(repo_root),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    grandchild_pid: int | None = None
    try:
        deadline = time.time() + 15
        while time.time() < deadline and not pid_path.exists():
            time.sleep(0.05)
        assert pid_path.exists(), "sleeper never reported its grandchild"
        grandchild_pid = int(pid_path.read_text(encoding="utf-8").strip())
        helper_process.send_signal(signal_module.SIGTERM)
        helper_process.wait(timeout=15)
        deadline = time.time() + 10
        alive = True
        while time.time() < deadline:
            try:
                os.kill(grandchild_pid, 0)
            except ProcessLookupError:
                alive = False
                break
            time.sleep(0.05)
        assert alive is False
    finally:
        if helper_process.poll() is None:
            helper_process.kill()
        if grandchild_pid is not None:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.kill(grandchild_pid, signal_module.SIGKILL)


def sys_executable() -> str:
    """Return the current interpreter path for subprocess fixtures."""
    import sys

    return sys.executable
