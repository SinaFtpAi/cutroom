"""Tests for the matte bridge operation: head JSON from an alpha video."""

import io
import json
import shutil
import subprocess
from pathlib import Path

import pytest
from matte.cutroom_node import MISSING_INPUT_CODE, HeadRequest, head_handler, main

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]


def _request(tmp_path: Path, inputs: dict[str, str] | None = None) -> BridgeRequest:
    """Build one head bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        inputs: Input name to path. Defaults to one ``alpha`` input.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="head",
        params={},
        inputs={"alpha": str(tmp_path / "alpha.mp4")} if inputs is None else inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _white_alpha(tmp_path: Path) -> Path:
    """Make a 3-frame all-white alpha video with ffmpeg, 96x64 at 30 fps.

    Args:
        tmp_path: Pytest temp directory receiving the synthetic alpha.

    Returns:
        The synthetic alpha video path. An all-white frame measures as
        top 0, center x 47.5 (the mean of columns 0..95), and no shoulder
        row inside a 64 px tall frame.
    """
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        pytest.skip("ffmpeg is not on PATH")
    alpha = tmp_path / "alpha.mp4"
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=white:size=96x64:rate=30:duration=0.1",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(alpha),
        ],
        check=True,
    )
    return alpha


def test_head_handler_writes_head_json_from_a_synthetic_alpha(tmp_path: Path) -> None:
    """Measure the white frames and move head.json into out_dir.

    Args:
        tmp_path: Pytest temp directory for the synthetic alpha and folders.
    """
    alpha = _white_alpha(tmp_path)
    request = _request(tmp_path, inputs={"alpha": str(alpha)})

    result = head_handler(HeadRequest(), request)

    output_path = Path(result.outputs["head"])
    assert output_path == tmp_path / "out" / "head.json"
    assert not (tmp_path / "tmp" / "head.json").exists()
    assert result.findings == []
    document = json.loads(output_path.read_text(encoding="utf-8"))
    assert document["width"] == 96
    assert document["height"] == 64
    assert document["fps"] == pytest.approx(30.0)
    assert document["frames"] == [[0, 47.5, None]] * 3


def test_head_handler_without_an_alpha_input_reports_the_missing_input(
    tmp_path: Path,
) -> None:
    """Refuse a request with no alpha input as one error finding, no outputs.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    result = head_handler(HeadRequest(), _request(tmp_path, inputs={}))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [MISSING_INPUT_CODE]


def test_run_head_round_trips_one_request_to_one_response(tmp_path: Path) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the synthetic alpha and folders.
    """
    alpha = _white_alpha(tmp_path)
    request = _request(tmp_path, inputs={"alpha": str(alpha)})
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("head", stdin=stdin, stdout=stdout)

    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"head": str(tmp_path / "out" / "head.json")}


def test_main_without_an_operation_argument_exits_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Refuse a bare invocation with exit 2 and one JSON error line.

    Args:
        capsys: Pytest fixture capturing the process output streams.
    """
    code = main([])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.out == ""
    assert json.loads(captured.err)["level"] == "error"
