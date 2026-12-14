"""Tests for the headtrack bridge operation: head JSON from video."""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any

import pytest
from headtrack.cutroom_node import (
    MISSING_INPUT_CODE,
    WEIGHTS_CODE,
    TrackRequest,
    main,
    track_handler,
)
from headtrack.detect import FaceLandmarkerWeightsError
from pydantic import ValidationError

from cutroom_py.node import run  # type: ignore[import-untyped]
from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse  # type: ignore[import-untyped]


def _request(
    tmp_path: Path,
    inputs: dict[str, str] | None = None,
    params: dict[str, Any] | None = None,
) -> BridgeRequest:
    """Build one headtrack bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        inputs: Input name to path. Defaults to one ``video`` input.
        params: Request params. Defaults to empty params.

    Returns:
        A request whose ``out_dir`` and ``tmp_dir`` sit under ``tmp_path``.
    """
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="track",
        params={} if params is None else params,
        inputs={"video": str(tmp_path / "in.mp4")} if inputs is None else inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


class _FakeDetector:
    """Stands in for the MediaPipe detector: records construction and close."""

    def __init__(self) -> None:
        """Starts open; `close` flips the flag the happy-path test reads."""
        self.closed = False

    def close(self) -> None:
        """Marks the detector released, like the real landmarker close."""
        self.closed = True


def _fake_track_video(
    source: Path,
    detector: object,
    sample_every: int,
    smoothing_window: int,
    proxy_height: int,
) -> dict[str, object]:
    """Return one fixed head document without decoding any video."""
    return {
        "fps": 25.0,
        "width": 960,
        "height": 540,
        "frames": [[200.0, 400.0, 0.0]],
    }


def test_track_handler_writes_head_json_and_moves_it_to_out_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The finished head JSON lands in out_dir and the tmp copy is gone."""
    monkeypatch.setattr("headtrack.cutroom_node.MediaPipeFaceDetector", _FakeDetector)
    monkeypatch.setattr("headtrack.cutroom_node.track_video", _fake_track_video)

    result = track_handler(TrackRequest(), _request(tmp_path))

    output_path = Path(result.outputs["head"])
    assert output_path == tmp_path / "out" / "head.json"
    document = json.loads(output_path.read_text(encoding="utf-8"))
    assert document["frames"] == [[200.0, 400.0, 0.0]]
    assert not (tmp_path / "tmp" / "head.json").exists()
    assert result.findings == []


def test_track_handler_without_a_video_input_reports_the_missing_input(
    tmp_path: Path,
) -> None:
    """Refuse a request with no video input as CR-E2110, no outputs.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    result = track_handler(TrackRequest(), _request(tmp_path, inputs={}))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [MISSING_INPUT_CODE]


def test_track_handler_reports_weights_setup_failures_as_e2111(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A weights verification failure maps to CR-E2111 with its exact hint.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        monkeypatch: Pytest fixture for breaking detector construction.
    """

    class _BrokenDetector:
        """Raises the weights error the real constructor raises on a bad cache."""

        def __init__(self) -> None:
            """Refuse construction the way a corrupt weights file does."""
            msg = "SHA-256 mismatch for face_landmarker.task"
            raise FaceLandmarkerWeightsError(msg)

    monkeypatch.setattr("headtrack.cutroom_node.MediaPipeFaceDetector", _BrokenDetector)

    result = track_handler(TrackRequest(), _request(tmp_path))

    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == [WEIGHTS_CODE]
    assert "Delete the cached weights" in result.findings[0].hint
    assert "setup script" in result.findings[0].hint


def test_track_request_rejects_an_even_smoothing_window() -> None:
    """An even window fails validation at the bridge boundary, mirroring TS."""
    with pytest.raises(ValidationError, match="odd"):
        TrackRequest(smoothing_window=4)


def test_run_rejects_an_even_smoothing_window_with_invalid_params(
    tmp_path: Path,
) -> None:
    """Round-trip: even smoothing answers ok=false naming the params field.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
    """
    request = _request(tmp_path, params={"smoothing_window": 4})
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()

    code = run("track", stdin=stdin, stdout=stdout)

    assert code == 1
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is False
    assert [finding.code for finding in response.findings] == ["CR-E2001"]
    error_rows = response.findings[0].data["errors"]  # type: ignore[index]
    assert error_rows[0]["loc"] == ["smoothing_window"]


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
