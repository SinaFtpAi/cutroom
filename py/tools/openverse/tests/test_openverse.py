"""Offline tests for the Openverse port: parsing, filters, file names, credits and the licence gate."""

from __future__ import annotations

import io
from typing import TYPE_CHECKING, Any

import pytest
from openverse.client import AudioHit, OpenverseError
from openverse.credits import CreditsFile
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
    hit = AudioHit.from_api(api_record())
    assert hit.duration_seconds == pytest.approx(3.155)
    assert hit.tags == ("whoosh", "sfx")
    assert hit.license == "cc0"


def test_hit_without_file_url_is_refused() -> None:
    with pytest.raises(OpenverseError):
        AudioHit.from_api(api_record(url=""))


def test_hit_without_id_is_refused() -> None:
    with pytest.raises(OpenverseError):
        AudioHit.from_api(api_record(id=""))


def test_credit_text_falls_back_when_api_sends_none() -> None:
    hit = AudioHit.from_api(api_record(attribution=None))
    assert hit.credit_text.startswith('"Deep Whoosh #1" by Kinoton, licence CC0')


def test_duration_and_tag_filters_keep_only_matching_hits() -> None:
    short = AudioHit.from_api(api_record(id="a" * 8, duration=800))
    long = AudioHit.from_api(api_record(id="b" * 8, duration=9000))
    untagged = AudioHit.from_api(api_record(id="c" * 8, duration=800, tags=[]))
    kept = HitFilter(min_seconds=0.5, max_seconds=2.0, required_tags=["Whoosh"]).apply(
        [short, long, untagged]
    )
    assert kept == [short]


def test_file_name_is_safe_and_keeps_the_extension() -> None:
    hit = AudioHit.from_api(api_record(title="Deep / Whoosh #1!"))
    assert Downloader.file_name(hit) == "eab8a6e2-deep-whoosh-1.mp3"


class _NoNetworkClient:
    """Stands in for the API client; the licence gate must refuse before any call."""

    def open_file(self, url: str) -> None:  # pragma: no cover - must never run
        raise AssertionError(f"downloaded {url} despite the licence gate")


class _BytesClient:
    """Serves fixed bytes for every file URL, counting the calls."""

    def __init__(self, payload: bytes) -> None:
        self.payload = payload
        self.calls = 0

    def open_file(self, url: str) -> io.BytesIO:
        self.calls += 1
        return io.BytesIO(self.payload)


def test_licence_gate_refuses_codes_outside_the_allowed_list(tmp_path: Path) -> None:
    hit = AudioHit.from_api(api_record(license="by-nc"))
    downloader = Downloader(_NoNetworkClient(), ["cc0", "by"])  # type: ignore[arg-type]
    with pytest.raises(LicenceRefusedError):
        downloader.fetch(hit, tmp_path, tmp_path / "credits.txt")


def test_fetch_writes_the_file_once_and_credits_it_once(tmp_path: Path) -> None:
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
        "eab8a6e2-deep-whoosh-1.mp3 | \"Deep Whoosh #1\" by Kinoton is marked with CC0 1.0. "
        "| source: https://freesound.org/people/Kinoton/sounds/351256"
    ]
    assert not list(tmp_path.glob("*.part"))


def test_allow_any_licence_downloads_a_refused_code(tmp_path: Path) -> None:
    hit = AudioHit.from_api(api_record(license="by-sa"))
    client = _BytesClient(b"bytes")
    downloader = Downloader(client, ["cc0", "by"])  # type: ignore[arg-type]
    saved = downloader.fetch(
        hit, tmp_path, tmp_path / "credits.txt", allow_any_licence=True
    )
    assert saved.exists()
