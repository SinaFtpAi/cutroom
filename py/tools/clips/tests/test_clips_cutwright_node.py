"""Tests for the clips bridge tool (task P14.10).

The handler reads the aligned transcript asset, writes the candidate
manifest to ``tmp_dir`` first and moves it into ``out_dir``, and
answers with the single JSON response. Missing or invalid inputs
become registered findings, never a crash without a response.
"""

import io
import json
from pathlib import Path

from cutwright_py.node import run
from cutwright_py.protocol import PROTOCOL_VERSION, BridgeRequest, BridgeResponse

from clips.cutwright_node import TOOL_VERSION, ClipsRequest, clips_handler
from clips.find import find_clips
from test_find_clips import _strong_transcript


def _request(
    tmp_path: Path,
    transcript: Path | None,
    *,
    params: dict[str, object] | None = None,
    face_track: Path | None = None,
) -> BridgeRequest:
    """Build one bridge request rooted in a pytest temp directory.

    Args:
        tmp_path: Pytest temp directory for the out and tmp folders.
        transcript: Transcript JSON file, or None for a missing input.
        params: Params override; defaults to an empty object.
        face_track: Optional face-track JSON file.

    Returns:
        The bridge request naming the ``find`` operation.
    """
    inputs: dict[str, str] = {}
    if transcript is not None:
        inputs["transcript"] = str(transcript)
    if face_track is not None:
        inputs["faceTrack"] = str(face_track)
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation="find",
        params=params if params is not None else {},
        inputs=inputs,
        out_dir=str(tmp_path / "out"),
        tmp_dir=str(tmp_path / "tmp"),
    )


def _write_transcript(tmp_path: Path) -> Path:
    """Write the strong fixture transcript into the temp directory.

    Args:
        tmp_path: Pytest temp directory.

    Returns:
        The transcript file path.
    """
    path = tmp_path / "words.json"
    path.write_text(json.dumps(_strong_transcript()), encoding="utf-8")
    return path


def test_handler_writes_candidates_manifest(tmp_path: Path) -> None:
    """The handler ships the manifest the pure finder produced.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    transcript = _write_transcript(tmp_path)
    result = clips_handler(ClipsRequest(), _request(tmp_path, transcript))
    assert result.findings == []
    out_path = Path(result.outputs["candidates"])
    assert out_path == tmp_path / "out" / "clips.json"
    manifest = json.loads(out_path.read_text(encoding="utf-8"))
    expected = find_clips(_strong_transcript())
    assert manifest["candidates"] == expected["candidates"]
    assert manifest["tool"] == "clips"
    assert manifest["toolVersion"] == TOOL_VERSION
    assert not (tmp_path / "tmp" / "clips.json").exists()


def test_handler_refuses_a_missing_transcript_input(tmp_path: Path) -> None:
    """No transcript input is a CR-E2110 refusal, not a crash.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    result = clips_handler(ClipsRequest(), _request(tmp_path, None))
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2110"]
    assert (
        result.findings[0].hint
        == "Connect an aligned transcript asset to the transcript port of the find node."
    )


def test_handler_refuses_invalid_transcript_json(tmp_path: Path) -> None:
    """A transcript that is not JSON becomes a CR-E2001 refusal.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    transcript = tmp_path / "words.json"
    transcript.write_text("{not json", encoding="utf-8")
    result = clips_handler(ClipsRequest(), _request(tmp_path, transcript))
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E2001"]


def test_handler_refuses_an_inverted_duration_window(tmp_path: Path) -> None:
    """minDurationSeconds past maxDurationSeconds is CR-E4307.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    transcript = _write_transcript(tmp_path)
    params = ClipsRequest(min_duration_seconds=50.0, max_duration_seconds=25.0)
    result = clips_handler(params, _request(tmp_path, transcript))
    assert result.outputs == {}
    assert [finding.code for finding in result.findings] == ["CR-E4307"]
    assert (
        result.findings[0].hint
        == "Set minDurationSeconds below maxDurationSeconds in the node params."
    )


def test_run_find_round_trips_one_request_to_one_response(tmp_path: Path) -> None:
    """Dispatch one stdin request to one stdout response with exit 0.

    Args:
        tmp_path: Pytest temp directory for the request folders.
    """
    transcript = _write_transcript(tmp_path)
    request = _request(tmp_path, transcript)
    stdin = io.StringIO(request.model_dump_json(by_alias=True))
    stdout = io.StringIO()
    code = run("find", stdin=stdin, stdout=stdout)
    assert code == 0
    response = BridgeResponse.model_validate_json(stdout.getvalue())
    assert response.ok is True
    assert response.outputs == {"candidates": str(tmp_path / "out" / "clips.json")}
    assert (tmp_path / "out" / "clips.json").is_file()
