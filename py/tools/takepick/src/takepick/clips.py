"""Render the preview clips and posters with ffmpeg, and remove clips that no manifest uses.

Every external program runs through a CommandRunner, so the tests can replace ffmpeg with a fake
that records the commands and never starts a process.
"""

from __future__ import annotations

import subprocess
from collections.abc import Sequence
from pathlib import Path
from typing import Final, Protocol

from takepick.config import TakepickError
from takepick.manifest import (
    CLIP_NAME_PATTERN,
    POSTER_SUFFIX,
    VIDEO_SUFFIX,
    Manifest,
    ManifestLine,
)

FFMPEG: Final[str] = "ffmpeg"
FFPROBE: Final[str] = "ffprobe"
# Two threads keeps a render from starving the rest of the machine.
THREADS: Final[str] = "2"
CLIP_START_DECIMALS: Final[int] = 3
CLIP_LENGTH_DECIMALS: Final[int] = 6
CLIP_CRF: Final[str] = "22"
CLIP_AUDIO_BITRATE: Final[str] = "160k"
POSTER_SECONDS: Final[str] = "0.6"
POSTER_QUALITY: Final[str] = "3"


class CommandRunner(Protocol):
    """Runs one external program and returns what it printed to standard output."""

    def run(self, command: Sequence[str]) -> str:
        """Run a command and wait for it to finish.

        Args:
            command: The program and its arguments.

        Returns:
            The standard output as text.

        Raises:
            TakepickError: If the program fails or is not installed.
        """
        ...


class SubprocessRunner:
    """Runs commands with subprocess. Error output goes straight to the terminal."""

    def run(self, command: Sequence[str]) -> str:
        """Run a command and wait for it.

        Args:
            command: The program and its arguments.

        Returns:
            The standard output as text.

        Raises:
            TakepickError: If the program fails or is not installed.
        """
        try:
            completed = subprocess.run(
                list(command), check=False, stdout=subprocess.PIPE, text=True
            )
        except FileNotFoundError as error:
            raise TakepickError(
                f"{command[0]} is not installed or not on PATH"
            ) from error
        if completed.returncode != 0:
            raise TakepickError(
                f"{command[0]} failed with exit code {completed.returncode}"
            )
        return completed.stdout


class ProxyProbe:
    """Reads the duration of the proxy video with ffprobe.

    Args:
        runner: Runs ffprobe.
    """

    def __init__(self, runner: CommandRunner) -> None:
        """Keep the runner.

        Args:
            runner: Runs ffprobe.
        """
        self._runner = runner

    def duration(self, proxy: Path) -> float:
        """Return the length of the proxy video in seconds.

        Args:
            proxy: The proxy video file.

        Returns:
            The duration in seconds.

        Raises:
            TakepickError: If the file is missing or ffprobe prints no number.
        """
        if not proxy.is_file():
            raise TakepickError(f"proxy video not found: {proxy}")
        output = self._runner.run(
            [
                FFPROBE,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "csv=p=0",
                str(proxy),
            ]
        )
        try:
            return float(output.strip())
        except ValueError as error:
            raise TakepickError(f"ffprobe printed no duration for {proxy}") from error


class ClipRenderer:
    """Renders the preview clips and posters of a line, skipping files that already exist.

    Args:
        runner: Runs ffmpeg.
    """

    def __init__(self, runner: CommandRunner) -> None:
        """Keep the runner.

        Args:
            runner: Runs ffmpeg.
        """
        self._runner = runner

    def render_line(self, line: ManifestLine, proxy: Path, clips_dir: Path) -> None:
        """Render every take clip, the whole-line clip and all their posters.

        Args:
            line: The manifest line.
            proxy: The proxy video.
            clips_dir: The folder of the clips.
        """
        for take in line.takes:
            self._render(
                proxy, take.clip_start, take.clip_end, clips_dir / take.clip_name
            )
        if line.region is not None:
            region = line.region
            self._render(proxy, region.start, region.end, clips_dir / region.clip_name)

    def _render(self, proxy: Path, start: float, end: float, target: Path) -> None:
        """Render one clip and its poster.

        Args:
            proxy: The proxy video.
            start: The clip start in seconds.
            end: The clip end in seconds.
            target: The clip file to write.
        """
        self._encode(proxy, start, end, target)
        self._poster(target)

    def _encode(self, proxy: Path, start: float, end: float, target: Path) -> None:
        """Encode one preview range. The clip is written under a part name, then renamed.

        Args:
            proxy: The proxy video.
            start: The clip start in seconds.
            end: The clip end in seconds.
            target: The clip file to write.
        """
        if self._is_ready(target):
            return
        part = target.with_name(f"{target.stem}.part{VIDEO_SUFFIX}")
        self._runner.run(
            [
                FFMPEG,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-threads",
                THREADS,
                "-ss",
                f"{start:.{CLIP_START_DECIMALS}f}",
                "-i",
                str(proxy),
                "-t",
                f"{end - start:.{CLIP_LENGTH_DECIMALS}f}",
                "-map",
                "0:v:0",
                "-map",
                "0:a:0",
                "-c:v",
                "libx264",
                "-threads",
                THREADS,
                "-preset",
                "veryfast",
                "-crf",
                CLIP_CRF,
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                CLIP_AUDIO_BITRATE,
                "-map_metadata",
                "-1",
                "-movflags",
                "+faststart",
                str(part),
            ]
        )
        part.replace(target)

    def _poster(self, clip: Path) -> None:
        """Write the still that the video element shows before the clip loads.

        Args:
            clip: The finished clip.
        """
        target = clip.with_suffix(POSTER_SUFFIX)
        if self._is_ready(target):
            return
        self._runner.run(
            [
                FFMPEG,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-threads",
                THREADS,
                "-ss",
                POSTER_SECONDS,
                "-i",
                str(clip),
                "-frames:v",
                "1",
                "-q:v",
                POSTER_QUALITY,
                "-update",
                "1",
                str(target),
            ]
        )

    @staticmethod
    def _is_ready(path: Path) -> bool:
        """Return whether a file exists and is not empty, so it need not be rendered again.

        Args:
            path: The file to check.

        Returns:
            True when the file exists with a size above zero.
        """
        return path.is_file() and path.stat().st_size > 0


class ClipPruner:
    """Deletes clip files that match the clip name pattern but that the manifest does not use."""

    def prune(self, clips_dir: Path, manifest: Manifest) -> list[str]:
        """Delete the unreferenced clip files and return their names.

        Files that do not match the clip name pattern are never touched.

        Args:
            clips_dir: The folder of the clips.
            manifest: The manifest whose clips must be kept.

        Returns:
            The names of the deleted files, sorted.
        """
        if not clips_dir.is_dir():
            return []
        keep = manifest.clip_files()
        deleted: list[str] = []
        for path in sorted(clips_dir.iterdir()):
            if (
                path.is_file()
                and CLIP_NAME_PATTERN.fullmatch(path.name) is not None
                and path.name not in keep
            ):
                path.unlink()
                deleted.append(path.name)
        return deleted
