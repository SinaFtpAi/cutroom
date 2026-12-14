"""Tests for the Openverse bridge operations: ``search`` and ``fetch`` (task P6.10)."""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
from openverse.client import AudioHit, OpenverseError
from openverse.cutroom_node import (
    API_CODE,
    LICENCE_CODE,
    NOT_FOUND_CODE,
    FetchParams,
    SearchParams,
    fetch_hit,
    search_hits,
)
from pydantic import ValidationError
from test_openverse import api_record

from cutroom_py.protocol import PROTOCOL_VERSION, BridgeRequest  # type: ignore[import-untyped]

if TYPE_CHECKING:
    from pathlib import Path


class _FakeClient:
    """In-memory Openverse client: canned hits, canned file bytes, no network."""

    def __init__(
        self,
        hits: list[AudioHit] | None = None,
        payload: bytes = b"fake audio bytes",
        search_error: str | None = None,
    ) -> None:
        """Init."""
        self._hits = hits if hits is not None else [AudioHit.from_api(api_record())]
        self._payload = payload
        self._search_error = search_error
        self.opened_urls: list[str] = []
        self.search_texts: list[str] = []

    def search(self, request: Any) -> list[AudioHit]:
        """Search."""
        self.search_texts.append(str(request.text))
        if self._search_error is not None:
            raise OpenverseError(self._search_error)
        wanted = frozenset(request.licenses)
        return [hit for hit in self._hits if hit.license in wanted]

    def get_hit(self, hit_id: str) -> AudioHit:
        """Get hit."""
        for hit in self._hits:
            if hit.id == hit_id:
                return hit
        raise OpenverseError(f"no such hit {hit_id}")

    def open_file(self, url: str) -> io.BytesIO:
        """Open file."""
        self.opened_urls.append(url)
        return io.BytesIO(self._payload)


def _request(tmp_path: Path, operation: str, inputs: dict[str, str] | None = None) -> BridgeRequest:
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


def test_search_writes_hits_with_licence_author_and_credit(tmp_path: Path) -> None:
    """Search writes hits with licence author and credit."""
    client = _FakeClient()
    params = SearchParams(query="deep whoosh")
    assert params.licences == ["cc0", "by"]
    response = search_hits(client, params, _request(tmp_path, "search"))  # type: ignore[arg-type]
    assert response.findings == []
    hits_path = response.outputs["hits"]
    assert hits_path is not None
    hits = json.loads(Path(hits_path).read_text(encoding="utf-8"))
    assert hits == [
        {
            "id": "eab8a6e2-0ac8-4615-9e0d-ebde30523783",
            "title": "Deep Whoosh #1",
            "author": "Kinoton",
            "licence": "cc0",
            "licenceUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
            "credit": '"Deep Whoosh #1" by Kinoton is marked with CC0 1.0.',
            "url": "https://freesound.org/people/Kinoton/sounds/351256",
            "fileUrl": "https://cdn.example.org/351256.mp3",
            "durationSeconds": pytest.approx(3.155),
            "tags": ["whoosh", "sfx"],
            "filetype": "mp3",
        }
    ]
    assert client.search_texts == ["deep whoosh"]


def test_search_api_failure_is_a_registered_finding(tmp_path: Path) -> None:
    """Search api failure is a registered finding."""
    client = _FakeClient(search_error="connection refused")
    response = search_hits(
        client,
        SearchParams(query="whoosh"),
        _request(tmp_path, "search"),  # type: ignore[arg-type]
    )
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == [API_CODE]
    assert response.findings[0].hint


def test_search_params_reject_an_empty_query_and_a_huge_limit() -> None:
    """Search params reject an empty query and a huge limit."""
    with pytest.raises(ValidationError):
        SearchParams(query="")
    with pytest.raises(ValidationError):
        SearchParams(query="whoosh", limit=21)


def test_fetch_lands_file_record_and_credit_line(tmp_path: Path) -> None:
    """Fetch lands file record and credit line."""
    client = _FakeClient()
    hit_id = "eab8a6e2-0ac8-4615-9e0d-ebde30523783"
    params = FetchParams(id=hit_id)
    response = fetch_hit(client, params, _request(tmp_path, "fetch"))  # type: ignore[arg-type]
    assert response.findings == []
    file_path = response.outputs["file"]
    record_path = response.outputs["record"]
    credits_path = response.outputs["credits"]
    assert file_path is not None and record_path is not None and credits_path is not None
    assert Path(file_path).read_bytes() == b"fake audio bytes"
    record = json.loads(Path(record_path).read_text(encoding="utf-8"))
    assert record == {
        "id": hit_id,
        "title": "Deep Whoosh #1",
        "path": "eab8a6e2-deep-whoosh-1.mp3",
        "kind": "sfx",
        "url": "https://freesound.org/people/Kinoton/sounds/351256",
        "fileUrl": "https://cdn.example.org/351256.mp3",
        "author": "Kinoton",
        "licence": "cc0",
        "licenceUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
        "credit": '"Deep Whoosh #1" by Kinoton is marked with CC0 1.0.',
    }
    credit_line = Path(credits_path).read_text(encoding="utf-8")
    assert credit_line.startswith("eab8a6e2-deep-whoosh-1.mp3 | ")
    assert "Kinoton" in credit_line
    assert client.opened_urls == ["https://cdn.example.org/351256.mp3"]


def test_fetch_refuses_a_disallowed_licence_before_downloading(tmp_path: Path) -> None:
    """Fetch refuses a disallowed licence before downloading."""
    hit = AudioHit.from_api(api_record(license="by-nc"))
    client = _FakeClient(hits=[hit])
    params = FetchParams(id=hit.id)
    response = fetch_hit(client, params, _request(tmp_path, "fetch"))  # type: ignore[arg-type]
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == [LICENCE_CODE]
    assert "by-nc" in response.findings[0].message
    assert client.opened_urls == []


def test_fetch_reads_the_hit_from_a_saved_search_file(tmp_path: Path) -> None:
    """Fetch reads the hit from a saved search file."""
    # The old tool's --from path: the record endpoint was unreliable, so
    # fetch can take the hit from a saved search result instead. The
    # fake client's get_hit raises if the handler asks the API.
    saved = tmp_path / "hits.json"
    saved.write_text(json.dumps([api_record()]), encoding="utf-8")

    class _NoRecordClient(_FakeClient):
        def get_hit(self, hit_id: str) -> AudioHit:
            """Get hit."""
            raise AssertionError("fetch asked the record endpoint despite --from hits")

    client = _NoRecordClient()
    request = _request(tmp_path, "fetch", inputs={"hits": str(saved)})
    response = fetch_hit(client, FetchParams(id="eab8a6e2-0ac8-4615-9e0d-ebde30523783"), request)  # type: ignore[arg-type]
    assert response.findings == []
    assert response.outputs["file"] is not None


def _cutroom_hit_document() -> dict[str, Any]:
    """One record shaped exactly like the documents ``search`` writes.

    Finding P6.10-1: ``licence``/``author`` spellings, ``url`` is the
    landing page and ``fileUrl`` is the direct file. A raw API record
    looks nothing like this, so the saved-file tests must use it.
    """
    return {
        "id": "eab8a6e2-0ac8-4615-9e0d-ebde30523783",
        "title": "Deep Whoosh #1",
        "author": "Kinoton",
        "licence": "cc0",
        "licenceUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
        "credit": '"Deep Whoosh #1" by Kinoton is marked with CC0 1.0.',
        "url": "https://freesound.org/people/Kinoton/sounds/351256",
        "fileUrl": "https://cdn.example.org/351256.mp3",
        "durationSeconds": 3.155,
        "tags": ["whoosh", "sfx"],
        "filetype": "mp3",
    }


def test_fetch_reads_a_cutroom_hit_document_from_the_saved_file(tmp_path: Path) -> None:
    """Fetch downloads fileUrl from a saved Cutroom-shaped search file."""
    saved = tmp_path / "hits.json"
    saved.write_text(json.dumps([_cutroom_hit_document()]), encoding="utf-8")

    class _NoRecordClient(_FakeClient):
        def get_hit(self, hit_id: str) -> AudioHit:
            """Get hit."""
            raise AssertionError("fetch asked the record endpoint despite --from hits")

    client = _NoRecordClient()
    request = _request(tmp_path, "fetch", inputs={"hits": str(saved)})
    params = FetchParams(id="eab8a6e2-0ac8-4615-9e0d-ebde30523783")
    response = fetch_hit(client, params, request)  # type: ignore[arg-type]
    assert response.findings == []
    # The direct file URL is downloaded, never the landing page in url.
    assert client.opened_urls == ["https://cdn.example.org/351256.mp3"]
    record_path = response.outputs["record"]
    assert record_path is not None
    record = json.loads(Path(record_path).read_text(encoding="utf-8"))
    assert record["licence"] == "cc0"
    assert record["author"] == "Kinoton"
    assert record["url"] == "https://freesound.org/people/Kinoton/sounds/351256"
    assert record["fileUrl"] == "https://cdn.example.org/351256.mp3"


def test_fetch_reads_the_cli_json_envelope_from_the_saved_file(tmp_path: Path) -> None:
    """Fetch accepts a saved ``sound search --json`` envelope file."""
    saved = tmp_path / "search.json"
    envelope = {
        "command": "sound search",
        "ok": True,
        "result": {"hits": [_cutroom_hit_document()]},
    }
    saved.write_text(json.dumps(envelope), encoding="utf-8")
    client = _FakeClient()
    request = _request(tmp_path, "fetch", inputs={"hits": str(saved)})
    params = FetchParams(id="eab8a6e2-0ac8-4615-9e0d-ebde30523783")
    response = fetch_hit(client, params, request)  # type: ignore[arg-type]
    assert response.findings == []
    assert client.opened_urls == ["https://cdn.example.org/351256.mp3"]


def test_fetch_refuses_a_cutroom_document_without_file_url(tmp_path: Path) -> None:
    """Fetch refuses an old saved document that has no fileUrl."""
    document = _cutroom_hit_document()
    del document["fileUrl"]
    saved = tmp_path / "hits.json"
    saved.write_text(json.dumps([document]), encoding="utf-8")
    client = _FakeClient()
    request = _request(tmp_path, "fetch", inputs={"hits": str(saved)})
    params = FetchParams(id="eab8a6e2-0ac8-4615-9e0d-ebde30523783")
    response = fetch_hit(client, params, request)  # type: ignore[arg-type]
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == [NOT_FOUND_CODE]
    assert client.opened_urls == []


def test_fetch_unknown_id_in_saved_search_is_not_found(tmp_path: Path) -> None:
    """Fetch unknown id in saved search is not found."""
    saved = tmp_path / "hits.json"
    saved.write_text(json.dumps([api_record()]), encoding="utf-8")
    request = _request(tmp_path, "fetch", inputs={"hits": str(saved)})
    client = _FakeClient()
    response = fetch_hit(client, FetchParams(id="no-such-id"), request)  # type: ignore[arg-type]
    assert response.outputs == {}
    assert [finding.code for finding in response.findings] == [NOT_FOUND_CODE]
    assert client.opened_urls == []
