"""Weights tests: pinned SHA-256 verification for cache, download, override."""

from __future__ import annotations

import hashlib
import urllib.error
from pathlib import Path

import pytest
from headtrack.detect import (
    FaceLandmarkerWeightsError,
    ensure_model_weights,
    model_path,
    sha256_file,
)

MODEL_NAME = "face_landmarker.task"
GOOD_BYTES = b"fake-landmarker-weights"


def _digest(content: bytes) -> str:
    """Returns the SHA-256 hex digest of `content`, computed independently."""
    return hashlib.sha256(content).hexdigest()


def _forbidden_download(url: str, destination: Path) -> None:
    """Fails the test when a valid cache entry triggers a download."""
    msg = "download must not run for a valid cache entry"
    raise AssertionError(msg)


def test_sha256_file_hashes_in_chunks(tmp_path: Path) -> None:
    """The streaming hash matches the one-shot digest."""
    payload = tmp_path / "weights.bin"
    payload.write_bytes(b"abc" * 1000)

    assert sha256_file(payload) == _digest(b"abc" * 1000)


def test_ensure_model_weights_accepts_a_cached_file_with_the_right_hash(
    tmp_path: Path,
) -> None:
    """A verified cache entry returns without any network work."""
    cache_path = tmp_path / MODEL_NAME
    cache_path.write_bytes(GOOD_BYTES)

    path = ensure_model_weights(
        cache_path, expected_sha256=_digest(GOOD_BYTES), downloader=_forbidden_download
    )

    assert path == cache_path
    assert path.read_bytes() == GOOD_BYTES


def test_ensure_model_weights_redownloads_a_corrupt_cache(tmp_path: Path) -> None:
    """A cache file with the wrong hash is replaced by a verified download."""
    cache_path = tmp_path / MODEL_NAME
    cache_path.write_bytes(b"corrupt-cache-bytes")

    def good_download(url: str, destination: Path) -> None:
        """Write the pinned weights to the unique temporary destination."""
        destination.write_bytes(GOOD_BYTES)

    path = ensure_model_weights(
        cache_path, expected_sha256=_digest(GOOD_BYTES), downloader=good_download
    )

    assert path == cache_path
    assert path.read_bytes() == GOOD_BYTES


def test_ensure_model_weights_rejects_a_corrupt_download(tmp_path: Path) -> None:
    """A download whose hash mismatches raises and never reaches the cache."""
    cache_path = tmp_path / MODEL_NAME

    def corrupt_download(url: str, destination: Path) -> None:
        """Write bytes that do not match the pinned SHA-256."""
        destination.write_bytes(b"corrupt-download")

    with pytest.raises(FaceLandmarkerWeightsError, match="SHA-256 mismatch"):
        ensure_model_weights(
            cache_path, expected_sha256=_digest(GOOD_BYTES), downloader=corrupt_download
        )

    assert not cache_path.exists()


def test_ensure_model_weights_reports_a_failed_download(tmp_path: Path) -> None:
    """A network failure during download raises the weights error."""
    cache_path = tmp_path / MODEL_NAME

    def failing_download(url: str, destination: Path) -> None:
        """Raise the network error a refused connection produces."""
        msg = "connection refused"
        raise urllib.error.URLError(msg)

    with pytest.raises(FaceLandmarkerWeightsError, match=r"download.*failed"):
        ensure_model_weights(
            cache_path, expected_sha256=_digest(GOOD_BYTES), downloader=failing_download
        )

    assert not cache_path.exists()


def test_model_path_accepts_a_verified_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An env override matching the pinned hash is returned as-is."""
    override = tmp_path / "custom.task"
    override.write_bytes(GOOD_BYTES)
    monkeypatch.setattr("headtrack.detect.MODEL_SHA256", _digest(GOOD_BYTES))
    monkeypatch.setenv("CUTWRIGHT_FACE_LANDMARKER_MODEL", str(override))

    assert model_path() == override


def test_model_path_rejects_a_corrupt_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An env override with the wrong hash refuses instead of loading."""
    override = tmp_path / "custom.task"
    override.write_bytes(b"not-the-pinned-weights")
    monkeypatch.setattr("headtrack.detect.MODEL_SHA256", _digest(GOOD_BYTES))
    monkeypatch.setenv("CUTWRIGHT_FACE_LANDMARKER_MODEL", str(override))

    with pytest.raises(FaceLandmarkerWeightsError, match="SHA-256 mismatch"):
        model_path()
