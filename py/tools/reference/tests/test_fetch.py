"""Tests for the reference fetch port (task P7.12): link, name and yt-dlp handling."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from reference.fetch import (
    ReferenceFetchError,
    build_command,
    derive_name,
    fetch_reference,
    safe_name,
    validate_url,
)


class FakeYtDlp:
    """Write the files yt-dlp would write and print the video path."""

    def __init__(self, directory: Path, stem: str, *, returncode: int = 0) -> None:
        """Keep where to write and the exit code to report."""
        self.directory = directory
        self.stem = stem
        self.returncode = returncode
        self.commands: list[list[str]] = []

    def __call__(self, command: list[str]) -> subprocess.CompletedProcess[str]:
        """Record the command, write the outputs and return the result."""
        self.commands.append(command)
        video = self.directory / f"{self.stem}.mp4"
        metadata = self.directory / f"{self.stem}.info.json"
        thumbnail = self.directory / f"{self.stem}.jpg"
        if self.returncode == 0:
            video.write_bytes(b"video")
            metadata.write_text('{"id": "test"}', encoding="utf-8")
            thumbnail.write_bytes(b"image")
        error = "" if self.returncode == 0 else "ERROR: unavailable"
        return subprocess.CompletedProcess(command, self.returncode, str(video) + "\n", error)


def _which_found(_name: str) -> str:
    """Pretend yt-dlp is installed."""
    return "/usr/bin/yt-dlp"


def test_valid_http_and_https_links_pass() -> None:
    """Only absolute http and https links are accepted."""
    assert validate_url("https://example.com/a").scheme == "https"
    assert validate_url("http://example.com/a").scheme == "http"
    for bad in ("file:///etc/passwd", "javascript:alert(1)", "ftp://x/y", "not a link"):
        with pytest.raises(ReferenceFetchError):
            validate_url(bad)


def test_names_that_could_leave_the_folder_are_rejected() -> None:
    """Path separators, parent names and empty stems are refused."""
    for name in ("../evil", "a/b", "", "..", ".hidden", "a" * 200):
        with pytest.raises(ReferenceFetchError):
            safe_name(name)
    assert safe_name("reel-42.mp4") == "reel-42.mp4"


def test_derive_name_uses_the_last_path_segment() -> None:
    """A link with no name option gets a safe stem from its path."""
    assert derive_name("https://example.com/reels/clean%20code/") == "clean-20code"
    assert derive_name("https://example.com/") == "reference"


def test_missing_yt_dlp_gives_an_actionable_error(tmp_path: Path) -> None:
    """When yt-dlp is absent the message names an install command."""
    with pytest.raises(ReferenceFetchError, match="uv tool install yt-dlp"):
        fetch_reference(
            "https://example.com/v",
            tmp_path / "refs",
            which=lambda _name: None,
        )


def test_fetch_writes_video_metadata_and_thumbnail(tmp_path: Path) -> None:
    """A successful run returns all three files and defaults to one video."""
    directory = tmp_path / "refs"
    runner = FakeYtDlp(directory, "reel-42")
    reference = fetch_reference(
        "https://www.instagram.com/reel/ABC123/",
        directory,
        name="reel-42",
        run=runner,
        which=_which_found,
    )
    assert Path(reference.video).name == "reel-42.mp4"
    assert Path(reference.metadata or "").name == "reel-42.info.json"
    assert Path(reference.thumbnail or "").name == "reel-42.jpg"
    command = runner.commands[0]
    assert "--no-playlist" in command
    assert "--write-info-json" in command
    assert "--write-thumbnail" in command
    assert "height<=1080" in " ".join(command)


def test_height_cap_reaches_the_command_and_playlist_is_always_refused(tmp_path: Path) -> None:
    """The command always carries --no-playlist; a lower cap reaches the selector."""
    directory = tmp_path / "refs"
    runner = FakeYtDlp(directory, "reel-42")
    fetch_reference(
        "https://example.com/v",
        directory,
        name="reel-42",
        max_height=720,
        run=runner,
        which=_which_found,
    )
    command = " ".join(runner.commands[0])
    assert "--no-playlist" in command
    assert "height<=720" in command
    assert build_command("https://example.com/v", directory, "reel-42", max_height=1080)[
        -1
    ] == "https://example.com/v"


def test_more_than_one_printed_video_is_refused(tmp_path: Path) -> None:
    """A runner printing two distinct video paths breaks the one-video contract."""
    directory = tmp_path / "refs"

    def two_videos(command: list[str]) -> subprocess.CompletedProcess[str]:
        """Write two videos and print both paths, like a playlist slip."""
        first = directory / "reel-42.mp4"
        second = directory / "reel-43.mp4"
        first.write_bytes(b"first")
        second.write_bytes(b"second")
        return subprocess.CompletedProcess(
            command, 0, f"{first}\n{second}\n", ""
        )

    with pytest.raises(ReferenceFetchError, match="more than one video"):
        fetch_reference(
            "https://example.com/v",
            directory,
            name="reel-42",
            run=two_videos,
            which=_which_found,
        )


def test_existing_video_is_not_downloaded_again(tmp_path: Path) -> None:
    """An existing output stem is refused before yt-dlp runs."""
    directory = tmp_path / "refs"
    directory.mkdir(parents=True)
    (directory / "reel-42.mp4").write_bytes(b"old")
    runner = FakeYtDlp(directory, "reel-42")
    with pytest.raises(ReferenceFetchError, match="already exists"):
        fetch_reference(
            "https://example.com/v",
            directory,
            name="reel-42",
            run=runner,
            which=_which_found,
        )
    assert runner.commands == []


def test_failed_download_reports_yt_dlp_stderr(tmp_path: Path) -> None:
    """A failed yt-dlp run becomes one typed fetch error."""
    directory = tmp_path / "refs"
    runner = FakeYtDlp(directory, "reel-42", returncode=1)
    with pytest.raises(ReferenceFetchError, match="unavailable"):
        fetch_reference(
            "https://example.com/v",
            directory,
            name="reel-42",
            run=runner,
            which=_which_found,
        )
