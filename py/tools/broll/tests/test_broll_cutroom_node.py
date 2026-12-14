"""Tests for the B-roll bridge operations: ``index`` and ``search`` (P7.12)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from broll.cutroom_node import (
    INDEX_CODE,
    SEARCH_CODE,
    IndexParams,
    SearchParams,
    index_to_request,
    search_to_request,
)
from pydantic import ValidationError
from test_broll_index import _library

from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest  # type: ignore[import-untyped]


def _request(
    tmp_path: Path, operation: str, inputs: dict[str, str] | None = None
) -> BridgeRequest:
    """One bridge request pointed at per-test out and tmp folders."""
    out_dir = tmp_path / "out"
    tmp_dir = tmp_path / "tmp"
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    return BridgeRequest(
        protocol=PROTOCOL_VERSION,
        operation=operation,
        params={},
        inputs=inputs or {},
        out_dir=str(out_dir),
        tmp_dir=str(tmp_dir),
    )


def test_index_writes_rights_cleared_assets_and_exclusions(tmp_path: Path) -> None:
    """The index operation writes assets with licences and lists exclusions."""
    allowed_root, _outside_root = _library(tmp_path)
    request = _request(tmp_path, "index")
    response = index_to_request(IndexParams(roots=[str(allowed_root)]), request)
    assert response.findings == []
    document = json.loads(Path(response.outputs["index"]).read_text(encoding="utf-8"))
    assert document["indexedCount"] == 3
    assert document["roots"] == [str(allowed_root.resolve())]
    names = {Path(asset["path"]).name for asset in document["assets"]}
    assert names == {
        "keyboard_typing_night.mp4",
        "server_rack_blink.mp4",
        "coffee_pour.mp4",
    }
    for asset in document["assets"]:
        assert asset["license"]
    reasons = {Path(item["path"]).name: item["reason"] for item in document["excluded"]}
    assert reasons["unknown_source.mp4"] == "missing rights record"


def test_index_missing_folder_is_a_registered_finding(tmp_path: Path) -> None:
    """A missing index folder becomes CR-E2150 with no outputs."""
    request = _request(tmp_path, "index")
    response = index_to_request(IndexParams(roots=[str(tmp_path / "missing")]), request)
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == [INDEX_CODE]


def test_search_reads_a_saved_index_input(tmp_path: Path) -> None:
    """Search over a saved index returns only rights-cleared candidates."""
    allowed_root, _outside_root = _library(tmp_path)
    index_response = index_to_request(
        IndexParams(roots=[str(allowed_root)]), _request(tmp_path, "index")
    )
    search_request = _request(
        tmp_path, "search", inputs={"index": index_response.outputs["index"]}
    )
    response = search_to_request(SearchParams(query="typing keyboard night"), search_request)
    assert response.findings == []
    document = json.loads(Path(response.outputs["results"]).read_text(encoding="utf-8"))
    assert document["indexedCount"] == 3
    assert len(document["candidates"]) == 1
    candidate = document["candidates"][0]
    assert Path(candidate["path"]).name == "keyboard_typing_night.mp4"
    assert candidate["license"] == "owned"
    assert "typing" in candidate["matchedTerms"]


def test_search_drops_tampered_saved_index_entries(tmp_path: Path) -> None:
    """Unknown licence, negative duration and outside paths are never searched."""
    allowed_root, outside_root = _library(tmp_path)
    resolved_root = allowed_root.resolve()

    def entry(name: str, **overrides: object) -> dict[str, object]:
        """One saved-index asset entry inside the allowed root, overridable."""
        asset: dict[str, object] = {
            "path": str(resolved_root / name),
            "root": str(resolved_root),
            "license": "owned",
            "source": "camera archive",
            "tags": ["typing"],
            "description": "Typing clip",
            "duration": 4.0,
        }
        asset.update(overrides)
        return asset

    document = {
        "tool": "broll",
        "toolVersion": "0.1.0",
        "roots": [str(resolved_root)],
        "indexedCount": 5,
        "excluded": [],
        "assets": [
            entry("keyboard_typing_night.mp4"),
            entry("server_rack_blink.mp4", license="unknown"),
            entry("coffee_pour.mp4", license=" Unknown ", duration=4.0),
            entry("server_rack_blink.mp4", duration=-1.0),
            entry("keyboard_typing_night.mp4", path=""),
            entry(
                "escaped_typing.mp4",
                path=str((outside_root / "escaped_typing.mp4").resolve()),
            ),
            entry(
                "escaped_typing.mp4",
                path=str((outside_root / "escaped_typing.mp4").resolve()),
                root=str(outside_root.resolve()),
            ),
        ],
    }
    saved_index = tmp_path / "saved-index.json"
    saved_index.write_text(json.dumps(document), encoding="utf-8")
    request = _request(tmp_path, "search", inputs={"index": str(saved_index)})
    response = search_to_request(SearchParams(query="typing"), request)
    assert response.findings == []
    searched = json.loads(Path(response.outputs["results"]).read_text(encoding="utf-8"))
    assert searched["indexedCount"] == 1
    assert [Path(item["path"]).name for item in searched["candidates"]] == [
        "keyboard_typing_night.mp4"
    ]


def test_search_without_roots_or_index_is_a_finding(tmp_path: Path) -> None:
    """Search with nothing to search is CR-E2151, not an empty success."""
    request = _request(tmp_path, "search")
    response = search_to_request(SearchParams(query="typing"), request)
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == [SEARCH_CODE]


def test_search_params_reject_an_empty_query() -> None:
    """The search query must not be empty."""
    with pytest.raises(ValidationError, match="query"):
        SearchParams(query="")
