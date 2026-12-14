"""Fetch one reference video with yt-dlp (port of Studio ``fetch_ref.py``).

The helper downloads one video, its metadata JSON and its thumbnail into
an explicit staging folder. It only accepts http and https links, refuses
a name that could leave the output folder, always passes
``--no-playlist`` so one link yields one video, and refuses to overwrite
an existing video. A missing yt-dlp gives one actionable message instead
of a traceback.
"""

from __future__ import annotations

import re
import shutil
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Final
from urllib.parse import ParseResult, urlparse

ALLOWED_SCHEMES: Final[frozenset[str]] = frozenset({"http", "https"})
SAFE_NAME_PATTERN: Final[re.Pattern[str]] = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
MAXIMUM_NAME_LENGTH: Final[int] = 120
DEFAULT_MAX_HEIGHT: Final[int] = 1080
VIDEO_SUFFIXES: Final[tuple[str, ...]] = (".mp4", ".mov", ".mkv", ".webm")
THUMBNAIL_SUFFIXES: Final[tuple[str, ...]] = (".jpg", ".jpeg", ".png", ".webp")

CommandRunner = Callable[[list[str]], subprocess.CompletedProcess[str]]
"""Runs one yt-dlp command and captures its text output."""


class ReferenceFetchError(Exception):
    """A bad link, name or download that the bridge maps to one finding."""


@dataclass(frozen=True)
class Reference:
    """The files downloaded for one reference.

    Attributes:
        url: The source link.
        name: The safe file stem used for every output.
        directory: The resolved output folder.
        video: The downloaded video file.
        metadata: The yt-dlp metadata JSON file, when it was written.
        thumbnail: The thumbnail image, when it was downloaded.
    """

    url: str
    name: str
    directory: str
    video: str
    metadata: str | None
    thumbnail: str | None


def _run(command: list[str]) -> subprocess.CompletedProcess[str]:
    """Run one yt-dlp command and capture its text output.

    Args:
        command: The program and its arguments.

    Returns:
        The completed process.

    Raises:
        ReferenceFetchError: If yt-dlp is not installed.
    """
    try:
        return subprocess.run(command, capture_output=True, text=True, check=False)
    except FileNotFoundError as error:
        raise ReferenceFetchError(_missing_tool_message()) from error


def _missing_tool_message() -> str:
    """Return the actionable message for a missing yt-dlp.

    Returns:
        The install hint naming the exact command to run.
    """
    return (
        "yt-dlp is not installed or not on PATH; install it with "
        "`uv tool install yt-dlp` or `python3 -m pip install --user yt-dlp`"
    )


def validate_url(url: str) -> ParseResult:
    """Validate a reference link.

    Args:
        url: The link to check.

    Returns:
        The parsed link.

    Raises:
        ReferenceFetchError: If the link is not an absolute http or https link.
    """
    parsed = urlparse(url.strip())
    if parsed.scheme.lower() not in ALLOWED_SCHEMES:
        scheme = parsed.scheme or "no scheme"
        raise ReferenceFetchError(
            f"reference link must start with http:// or https://, got {scheme}"
        )
    if not parsed.netloc:
        raise ReferenceFetchError("reference link has no host")
    return parsed


def safe_name(name: str) -> str:
    """Validate a file stem that stays inside the output folder.

    Args:
        name: The requested file stem.

    Returns:
        The validated stem.

    Raises:
        ReferenceFetchError: If the stem is empty, too long or could leave the folder.
    """
    candidate = name.strip()
    if not candidate:
        raise ReferenceFetchError("reference name must not be empty")
    if len(candidate) > MAXIMUM_NAME_LENGTH:
        raise ReferenceFetchError(f"reference name is longer than {MAXIMUM_NAME_LENGTH} characters")
    if not SAFE_NAME_PATTERN.fullmatch(candidate):
        raise ReferenceFetchError(
            "reference name may hold only letters, digits, dot, dash and underscore, "
            "and must start with a letter or digit"
        )
    return candidate


def derive_name(url: str) -> str:
    """Derive a safe file stem from the last part of a link.

    Args:
        url: The validated reference link.

    Returns:
        A safe stem, or "reference" when the path has no usable part.
    """
    segment = urlparse(url).path.rstrip("/").rsplit("/", 1)[-1]
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", segment).strip(".-_")
    return cleaned[:MAXIMUM_NAME_LENGTH] or "reference"


def _confined_path(directory: Path, filename: str) -> Path:
    """Build a path and prove it stays inside the output folder.

    Args:
        directory: The resolved output folder.
        filename: The file name to place there.

    Returns:
        The resolved path.

    Raises:
        ReferenceFetchError: If the path would escape the output folder.
    """
    target = (directory / filename).resolve()
    if target.parent != directory:
        raise ReferenceFetchError(f"{filename} would leave the output folder")
    return target


def build_command(
    url: str,
    directory: Path,
    name: str,
    *,
    max_height: int,
) -> list[str]:
    """Build the yt-dlp command for one reference.

    Args:
        url: The validated reference link.
        directory: The resolved output folder.
        name: The safe file stem.
        max_height: The tallest video height to accept.

    Returns:
        The command and its arguments.
    """
    selector = (
        f"bv*[ext=mp4][height<={max_height}]+ba[ext=m4a]"
        f"/b[ext=mp4][height<={max_height}]/b"
    )
    command = [
        "yt-dlp",
        "--no-progress",
        "--no-playlist",
        "--write-info-json",
        "--write-thumbnail",
        "--convert-thumbnails",
        "jpg",
        "--format",
        selector,
        "--merge-output-format",
        "mp4",
        "--output",
        str(directory / f"{name}.%(ext)s"),
        "--print",
        "after_move:filepath",
        url,
    ]
    return command


def _first_existing(directory: Path, name: str, suffixes: tuple[str, ...]) -> Path | None:
    """Return the first file with the stem and one of the suffixes.

    Args:
        directory: The output folder.
        name: The file stem.
        suffixes: The suffixes to try, in order.

    Returns:
        The existing path, or None.
    """
    for suffix in suffixes:
        candidate = directory / f"{name}{suffix}"
        if candidate.is_file():
            return candidate
    return None


def fetch_reference(
    url: str,
    out_dir: Path,
    *,
    name: str | None = None,
    max_height: int = DEFAULT_MAX_HEIGHT,
    run: CommandRunner | None = None,
    which: Callable[[str], str | None] | None = None,
) -> Reference:
    """Download one reference video, its metadata and its thumbnail.

    Args:
        url: The http or https reference link.
        out_dir: The output folder. It is created when missing.
        name: The file stem. Defaults to the last part of the link.
        max_height: The tallest video height to accept.
        run: Runs yt-dlp. Defaults to the real subprocess runner. Tests pass a fake.
        which: Finds yt-dlp. Defaults to ``shutil.which``. Tests pass a fake.

    Returns:
        The downloaded files.

    Raises:
        ReferenceFetchError: If the link, name or folder is invalid, yt-dlp
            is missing, or the download fails.
    """
    validate_url(url)
    if max_height < 1:
        raise ReferenceFetchError("maximum height must be a positive number")
    finder = shutil.which if which is None else which
    if finder("yt-dlp") is None:
        raise ReferenceFetchError(_missing_tool_message())

    directory = out_dir.resolve()
    directory.mkdir(parents=True, exist_ok=True)
    stem = safe_name(name) if name is not None else derive_name(url)
    video_path = _confined_path(directory, f"{stem}.mp4")
    if video_path.exists():
        raise ReferenceFetchError(f"reference already exists: {video_path}")

    runner = _run if run is None else run
    result = runner(build_command(url, directory, stem, max_height=max_height))
    if result.returncode != 0:
        detail = result.stderr.strip() or f"exit {result.returncode}"
        raise ReferenceFetchError(f"yt-dlp failed: {detail}")

    # Prefer the paths yt-dlp prints, then fall back to the known suffixes.
    # More than one distinct video path breaks the one-video contract (a
    # playlist link slipped past --no-playlist), so refuse instead of
    # silently keeping the last entry under the requested name.
    printed = [
        Path(line.strip()).resolve() for line in result.stdout.splitlines() if line.strip()
    ]
    printed_videos: list[Path] = []
    for candidate in printed:
        if (
            candidate.is_file()
            and candidate.parent == directory
            and candidate.suffix.lower() in VIDEO_SUFFIXES
            and candidate not in printed_videos
        ):
            printed_videos.append(candidate)
    if len(printed_videos) > 1:
        names = ", ".join(candidate.name for candidate in printed_videos)
        raise ReferenceFetchError(
            f"yt-dlp reported more than one video ({names}); "
            "reference fetch downloads exactly one video"
        )
    video = printed_videos[0] if printed_videos else None
    if video is None:
        video = _first_existing(directory, stem, VIDEO_SUFFIXES)
    if video is None:
        raise ReferenceFetchError(f"yt-dlp finished but wrote no video for {stem} in {directory}")

    metadata = _first_existing(directory, f"{stem}.info", (".json",))
    thumbnail = _first_existing(directory, stem, THUMBNAIL_SUFFIXES)
    return Reference(
        url=url,
        name=stem,
        directory=str(directory),
        video=str(video),
        metadata=str(metadata) if metadata is not None else None,
        thumbnail=str(thumbnail) if thumbnail is not None else None,
    )
