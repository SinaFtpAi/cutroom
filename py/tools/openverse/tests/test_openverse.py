"""Offline tests for the Openverse port.

Parsing, filters, file names, credits and the licence gate, with no
network: every client here is an in-memory fake.
"""

from __future__ import annotations

import io
import json
import urllib.parse
import urllib.request
from typing import TYPE_CHECKING, Any

import pytest
from openverse.client import (
    ApiSettings,
    AudioHit,
    OpenverseClient,
    OpenverseError,
    SearchRequest,
)
from openverse.download import Downloader, LicenceRefusedError
from openverse.filters import HitFilter

if TYPE_CHECKING:
    from pathlib import Path


def api_record(**overrides: Any) -> dict[str, Any]:
    """A record shaped like one result from the audio endpoint, with overrides."""
    record: dict[str, Any] = {
        "id": "eab8a6e2-0ac8-4615-9e0d-ebde30523783",
        "title": "Deep Whoosh #1",
        "creator": "Kinoton",
        "license": "cc0",
        "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
        "duration": 3155,
        "filetype": "mp3",
        "url": "https://cdn.example.org/351256.mp3",
        "foreign_landing_url": "https://freesound.org/people/Kinoton/sounds/351256",
        "attribution": '"Deep Whoosh #1" by Kinoton is marked with CC0 1.0.',
        "tags": [{"name": "whoosh"}, {"name": "sfx"}],
    }
    record.update(overrides)
    return record


def test_hit_reads_duration_in_seconds_and_tags() -> None:
    """Hit reads duration in seconds and tags."""
    hit = AudioHit.from_api(api_record())
    assert hit.duration_seconds == pytest.approx(3.155)
    assert hit.tags == ("whoosh", "sfx")
    assert hit.license == "cc0"


def test_hit_without_file_url_is_refused() -> None:
    """Hit without file url is refused."""
    with pytest.raises(OpenverseError):
        AudioHit.from_api(api_record(url=""))


def test_hit_without_id_is_refused() -> None:
    """Hit without id is refused."""
    with pytest.raises(OpenverseError):
        AudioHit.from_api(api_record(id=""))


def test_credit_text_falls_back_when_api_sends_none() -> None:
    """Credit text falls back when api sends none."""
    hit = AudioHit.from_api(api_record(attribution=None))
    assert hit.credit_text.startswith('"Deep Whoosh #1" by Kinoton, licence CC0')


def test_duration_and_tag_filters_keep_only_matching_hits() -> None:
    """Duration and tag filters keep only matching hits."""
    short = AudioHit.from_api(api_record(id="a" * 8, duration=800))
    long = AudioHit.from_api(api_record(id="b" * 8, duration=9000))
    untagged = AudioHit.from_api(api_record(id="c" * 8, duration=800, tags=[]))
    kept = HitFilter(min_seconds=0.5, max_seconds=2.0, required_tags=["Whoosh"]).apply(
        [short, long, untagged]
    )
    assert kept == [short]


def test_file_name_is_safe_and_keeps_the_extension() -> None:
    """File name is safe and keeps the extension."""
    hit = AudioHit.from_api(api_record(title="Deep / Whoosh #1!"))
    assert Downloader.file_name(hit) == "eab8a6e2-deep-whoosh-1.mp3"


class _NoNetworkClient:
    """Stands in for the API client; the licence gate must refuse before any call."""

    def open_file(self, url: str) -> None:  # pragma: no cover - must never run
        raise AssertionError(f"downloaded {url} despite the licence gate")


class _BytesClient:
    """Serves fixed bytes for every file URL, counting the calls."""

    def __init__(self, payload: bytes) -> None:
        """Init."""
        self.payload = payload
        self.calls = 0

    def open_file(self, url: str) -> io.BytesIO:
        """Open file."""
        self.calls += 1
        return io.BytesIO(self.payload)


def test_licence_gate_refuses_codes_outside_the_allowed_list(tmp_path: Path) -> None:
    """Licence gate refuses codes outside the allowed list."""
    hit = AudioHit.from_api(api_record(license="by-nc"))
    downloader = Downloader(_NoNetworkClient(), ["cc0", "by"])  # type: ignore[arg-type]
    with pytest.raises(LicenceRefusedError):
        downloader.fetch(hit, tmp_path, tmp_path / "credits.txt")


def test_fetch_writes_the_file_once_and_credits_it_once(tmp_path: Path) -> None:
    """Fetch writes the file once and credits it once."""
    hit = AudioHit.from_api(api_record())
    client = _BytesClient(b"fake audio bytes")
    downloader = Downloader(client, ["cc0", "by"])  # type: ignore[arg-type]
    first = downloader.fetch(hit, tmp_path, tmp_path / "credits.txt")
    second = downloader.fetch(hit, tmp_path, tmp_path / "credits.txt")
    assert first == second
    assert client.calls == 1
    assert first.read_bytes() == b"fake audio bytes"
    lines = (tmp_path / "credits.txt").read_text(encoding="utf-8").splitlines()
    assert lines == [
        'eab8a6e2-deep-whoosh-1.mp3 | "Deep Whoosh #1" by Kinoton is marked with CC0 1.0. '
        "| source: https://freesound.org/people/Kinoton/sounds/351256"
    ]
    assert not list(tmp_path.glob("*.part"))


class _StubbedClient(OpenverseClient):
    """The real client with its one network seam stubbed to canned JSON."""

    def __init__(self, payload: dict[str, Any]) -> None:
        """Keep the canned reply body and record every URL asked for."""
        super().__init__(
            ApiSettings(
                base_url="https://api.openverse.org/v1",
                timeout_seconds=5.0,
                user_agent="cutroom-test/0.1",
            )
        )
        self._body = json.dumps(payload).encode("utf-8")
        self.urls: list[str] = []

    def _open(self, url: str, accept: str) -> io.BytesIO:  # type: ignore[override]
        """Record the URL and answer with the canned JSON body."""
        self.urls.append(url)
        return io.BytesIO(self._body)


def _search_payload() -> dict[str, Any]:
    """One reply holding cc0, by, by-sa and by-nc records."""
    return {
        "results": [
            api_record(id="cc0-hit", license="cc0"),
            api_record(id="by-hit", license="by"),
            api_record(id="by-sa-hit", license="by-sa"),
            api_record(id="by-nc-hit", license="by-nc"),
        ]
    }


def test_search_sends_the_commercial_filter_for_cc0_and_by() -> None:
    """Search sends license_type=commercial when every wanted code allows it."""
    client = _StubbedClient(_search_payload())
    hits = client.search(SearchRequest(text="whoosh", licenses=("cc0", "by"), page_size=20))
    query = urllib.parse.parse_qs(urllib.parse.urlparse(client.urls[0]).query)
    assert query.get("license_type") == ["commercial"]
    assert [hit.id for hit in hits] == ["cc0-hit", "by-hit"]


def test_search_omits_the_commercial_filter_for_by_nc() -> None:
    """Search omits license_type for by-nc and still keeps only by-nc hits."""
    client = _StubbedClient(_search_payload())
    hits = client.search(SearchRequest(text="whoosh", licenses=("by-nc",), page_size=20))
    query = urllib.parse.parse_qs(urllib.parse.urlparse(client.urls[0]).query)
    assert "license_type" not in query
    assert [hit.id for hit in hits] == ["by-nc-hit"]


def test_search_omits_the_commercial_filter_for_a_mixed_list() -> None:
    """Search omits license_type when any wanted code is non-commercial."""
    client = _StubbedClient(_search_payload())
    hits = client.search(
        SearchRequest(text="whoosh", licenses=("cc0", "by-nc"), page_size=20)
    )
    query = urllib.parse.parse_qs(urllib.parse.urlparse(client.urls[0]).query)
    assert "license_type" not in query
    assert [hit.id for hit in hits] == ["cc0-hit", "by-nc-hit"]


def test_allow_any_licence_downloads_a_refused_code(tmp_path: Path) -> None:
    """Allow any licence downloads a refused code."""
    hit = AudioHit.from_api(api_record(license="by-sa"))
    client = _BytesClient(b"bytes")
    downloader = Downloader(client, ["cc0", "by"])  # type: ignore[arg-type]
    saved = downloader.fetch(hit, tmp_path, tmp_path / "credits.txt", allow_any_licence=True)
    assert saved.exists()


def _real_client() -> OpenverseClient:
    """The real client; tests that use it must fail before any network call."""
    return OpenverseClient(
        ApiSettings(
            base_url="https://api.openverse.org/v1",
            timeout_seconds=5.0,
            user_agent="cutroom-test/0.1",
        )
    )


@pytest.mark.parametrize(
    "url",
    ["file:///etc/passwd", "ftp://example.org/a.mp3", "data:text/plain,hi", "/etc/passwd"],
)
def test_open_file_refuses_non_web_schemes(url: str) -> None:
    """open_file refuses file://, ftp://, data: and scheme-less URLs before any request."""
    with pytest.raises(OpenverseError, match="only https and http"):
        _real_client().open_file(url)


def test_redirect_to_a_non_web_scheme_is_refused() -> None:
    """A redirect from an https file host to ftp:// is not followed."""
    from openverse.client import _WebOnlyRedirectHandler

    handler = _WebOnlyRedirectHandler()
    request = urllib.request.Request("https://cdn.example.org/a.mp3")
    with pytest.raises(OpenverseError, match="only https and http"):
        handler.redirect_request(request, None, 302, "Found", {}, "ftp://evil.example/a.mp3")


class _RawBodyClient(_StubbedClient):
    """The stubbed client answering with raw bytes instead of JSON."""

    def __init__(self, body: bytes) -> None:
        """Keep the raw reply body."""
        super().__init__({})
        self._body = body


@pytest.mark.parametrize("body", [b"<html>busy</html>", b"\xff\xfe not utf-8"])
def test_unreadable_reply_is_an_openverse_error(body: bytes) -> None:
    """A reply that is not JSON (or not UTF-8) raises OpenverseError, not a raw ValueError."""
    with pytest.raises(OpenverseError, match="valid JSON"):
        _RawBodyClient(body).get_hit("any-id")


def test_file_name_strips_traversal_from_id_and_filetype() -> None:
    """An id or file type holding ../ never becomes a path separator."""
    hit = AudioHit.from_api(api_record(id="../../etc", filetype="/../../x"))
    name = Downloader.file_name(hit)
    assert name == "etc-deep-whoosh-1.x"
    assert "/" not in name
    assert ".." not in name


def test_fetch_with_traversal_id_stays_inside_the_folder(tmp_path: Path) -> None:
    """A hostile id and file type still save the file inside the target folder."""
    folder = tmp_path / "library"
    hit = AudioHit.from_api(api_record(id="../../../escape", filetype="../mp3"))
    downloader = Downloader(_BytesClient(b"bytes"), ["cc0"])  # type: ignore[arg-type]
    saved = downloader.fetch(hit, folder, tmp_path / "credits.txt")
    assert saved.parent == folder
    assert saved.name == "escape-deep-whoosh-1.mp3"
    assert sorted(path.name for path in tmp_path.iterdir()) == ["credits.txt", "library"]


def test_fetch_refuses_a_name_that_leaves_the_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The folder guard refuses a file name that would land outside the folder."""
    monkeypatch.setattr(Downloader, "file_name", staticmethod(lambda hit: "../outside.mp3"))
    downloader = Downloader(_NoNetworkClient(), ["cc0"])  # type: ignore[arg-type]
    with pytest.raises(OpenverseError, match="leaves"):
        downloader.fetch(AudioHit.from_api(api_record()), tmp_path / "lib", tmp_path / "c.txt")
    assert not (tmp_path / "outside.mp3").exists()
