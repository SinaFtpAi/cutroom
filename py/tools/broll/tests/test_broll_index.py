"""Tests for the B-roll library port (task P7.12): rights gating and search."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from broll.index import BrollIndexError, _probe_duration, scan_roots
from broll.search import search_assets


def _library(base: Path) -> tuple[Path, Path]:
    """Build a rights-cleared library plus an outside folder; return both roots."""
    allowed_root = base / "owned-broll"
    outside_root = base / "outside"
    allowed_root.mkdir()
    outside_root.mkdir()

    (allowed_root / "keyboard_typing_night.mp4").write_bytes(b"mp4-1")
    (allowed_root / "keyboard_typing_night.mp4.rights.json").write_text(
        json.dumps(
            {
                "license": "owned",
                "allowed": True,
                "source": "camera archive",
                "tags": ["keyboard", "typing", "terminal", "night"],
                "description": "Hands typing code at night",
                "duration": 6.5,
            }
        ),
        encoding="utf-8",
    )
    (allowed_root / "server_rack_blink.mp4").write_bytes(b"mp4-2")
    (allowed_root / "coffee_pour.mp4").write_bytes(b"mp4-3")
    (allowed_root / "restricted_clip.mp4").write_bytes(b"mp4-denied")
    (allowed_root / "unknown_source.mp4").write_bytes(b"mp4-unknown")
    (allowed_root / "rights.json").write_text(
        json.dumps(
            {
                "server_rack_blink.mp4": {
                    "license": "CC0",
                    "allowed": True,
                    "source": "Mixkit",
                    "tags": ["server", "rack", "deploy"],
                    "description": "Blinking server lights",
                    "duration": 2.2,
                },
                "coffee_pour.mp4": {
                    "license": "owned",
                    "allowed": True,
                    "source": "camera archive",
                    "tags": ["coffee", "morning", "desk"],
                    "description": "Pouring coffee at desk",
                    "duration": 5.0,
                },
                "restricted_clip.mp4": {
                    "license": "editorial-only",
                    "allowed": False,
                    "tags": ["keyboard", "typing"],
                },
            }
        ),
        encoding="utf-8",
    )

    outside_clip = outside_root / "escaped_typing.mp4"
    outside_clip.write_bytes(b"outside")
    outside_clip.with_name("escaped_typing.mp4.rights.json").write_text(
        json.dumps({"license": "owned", "allowed": True, "tags": ["typing"]}),
        encoding="utf-8",
    )
    (allowed_root / "symlink_escape.mp4").symlink_to(outside_clip)
    return allowed_root, outside_root


def test_scan_excludes_outside_roots_and_unlicensed_media(tmp_path: Path) -> None:
    """Only rights-cleared media inside selected roots is indexed."""
    allowed_root, _outside_root = _library(tmp_path)
    assets, excluded = scan_roots([allowed_root])
    assert {asset.path.name for asset in assets} == {
        "keyboard_typing_night.mp4",
        "server_rack_blink.mp4",
        "coffee_pour.mp4",
    }
    reasons = {Path(item["path"]).name: item["reason"] for item in excluded}
    assert reasons["unknown_source.mp4"] == "missing rights record"
    assert reasons["restricted_clip.mp4"] == "rights not cleared"
    assert reasons["symlink_escape.mp4"] == "outside selected roots"
    # Read-only: the media bytes are untouched.
    assert (allowed_root / "keyboard_typing_night.mp4").read_bytes() == b"mp4-1"


def test_scan_rejects_null_nonstring_and_empty_licenses(tmp_path: Path) -> None:
    """Rights with allowed=true but a bad licence are excluded."""
    root = tmp_path / "clips"
    root.mkdir()
    for name, licence_value in (
        ("null_lic.mp4", None),
        ("num_lic.mp4", 123),
        ("empty_lic.mp4", "  "),
    ):
        (root / name).write_bytes(b"mp4")
        (root / f"{name}.rights.json").write_text(
            json.dumps(
                {
                    "license": licence_value,
                    "allowed": True,
                    "tags": ["test"],
                    "duration": 2.0,
                }
            ),
            encoding="utf-8",
        )
    assets, excluded = scan_roots([root])
    assert assets == []
    assert {item["reason"] for item in excluded} == {"rights not cleared"}


def test_probe_duration_is_none_when_ffprobe_is_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A missing ffprobe gives the documented None, not a crash."""

    def missing_ffprobe(*_args: object, **_kwargs: object) -> None:
        """Pretend the ffprobe program does not exist."""
        raise FileNotFoundError("ffprobe")

    monkeypatch.setattr("broll.index.subprocess.run", missing_ffprobe)
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"mp4")
    assert _probe_duration(clip) is None


def test_scan_tolerates_missing_ffprobe_and_bad_utf8_sidecar(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Missing ffprobe yields duration None; a non-UTF-8 sidecar excludes one file."""
    root = tmp_path / "clips"
    root.mkdir()
    (root / "good.mp4").write_bytes(b"mp4-good")
    (root / "good.mp4.rights.json").write_text(
        json.dumps(
            {
                "license": "owned",
                "allowed": True,
                "tags": ["typing"],
                "description": "Good clip",
            }
        ),
        encoding="utf-8",
    )
    (root / "bad.mp4").write_bytes(b"mp4-bad")
    (root / "bad.mp4.rights.json").write_bytes(b"\xff\xfe not utf-8")

    def missing_ffprobe(*_args: object, **_kwargs: object) -> None:
        """Pretend the ffprobe program does not exist."""
        raise FileNotFoundError("ffprobe")

    monkeypatch.setattr("broll.index.subprocess.run", missing_ffprobe)
    assets, excluded = scan_roots([root])
    assert [asset.path.name for asset in assets] == ["good.mp4"]
    assert assets[0].duration is None
    reasons = {Path(item["path"]).name: item["reason"] for item in excluded}
    assert reasons["bad.mp4"] == "unreadable rights record"


def test_scan_excludes_a_sidecar_that_cannot_be_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An OSError reading a sidecar excludes only that file."""
    root = tmp_path / "clips"
    root.mkdir()
    (root / "good.mp4").write_bytes(b"mp4-good")
    (root / "rights.json").write_text(
        json.dumps(
            {
                "good.mp4": {
                    "license": "owned",
                    "allowed": True,
                    "tags": ["typing"],
                    "duration": 1.5,
                }
            }
        ),
        encoding="utf-8",
    )
    (root / "denied.mp4").write_bytes(b"mp4-denied")
    (root / "denied.mp4.rights.json").write_text(
        json.dumps({"license": "owned", "allowed": True, "duration": 1.0}),
        encoding="utf-8",
    )
    original_read_text = Path.read_text

    def guarded_read_text(
        self: Path,
        encoding: str | None = None,
        errors: str | None = None,
    ) -> str:
        """Refuse the per-file sidecar, read everything else for real."""
        if self.name.endswith(".rights.json"):
            raise PermissionError("denied")
        return original_read_text(self, encoding=encoding, errors=errors)

    monkeypatch.setattr(Path, "read_text", guarded_read_text)
    assets, excluded = scan_roots([root])
    assert [asset.path.name for asset in assets] == ["good.mp4"]
    reasons = {Path(item["path"]).name: item["reason"] for item in excluded}
    assert reasons["denied.mp4"] == "unreadable rights record"


def test_scan_missing_root_is_an_error(tmp_path: Path) -> None:
    """A folder that does not exist fails loudly instead of indexing nothing."""
    with pytest.raises(BrollIndexError, match="root directory not found"):
        scan_roots([tmp_path / "missing"])


def test_search_ranks_rights_cleared_assets_and_clamps_trim(tmp_path: Path) -> None:
    """Search matches tags first and clamps the trim to the clip length."""
    allowed_root, _outside_root = _library(tmp_path)
    assets, _excluded = scan_roots([allowed_root])

    typing_hits = search_assets("Typing code on keyboard at night", assets, top_k=3)
    assert len(typing_hits) == 1
    assert Path(typing_hits[0]["path"]).name == "keyboard_typing_night.mp4"
    assert typing_hits[0]["license"] == "owned"
    assert typing_hits[0]["trimStart"] == 0.0
    assert typing_hits[0]["trimEnd"] == 3.0

    deploy_hits = search_assets(
        "Deploy to server rack", assets, top_k=3, desired_duration_seconds=5.0
    )
    assert len(deploy_hits) == 1
    assert Path(deploy_hits[0]["path"]).name == "server_rack_blink.mp4"
    # The beat wants 5.0s, the clip is 2.2s, so the trim clamps to 2.2s.
    assert deploy_hits[0]["trimEnd"] == 2.2

    # No asset matches unrelated words, and unlicensed media never appears.
    assert search_assets("underwater basket weaving", assets) == []
