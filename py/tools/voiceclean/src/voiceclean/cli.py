"""Command line: `voiceclean run`."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import TYPE_CHECKING

from voiceclean.config import DEFAULT_CONFIG, SettingsLoader
from voiceclean.pipeline import VoiceCleanPipeline

if TYPE_CHECKING:
    from collections.abc import Sequence


class ConsoleProgress:
    """Shows chunk progress on stderr, one line that updates in place."""

    def __call__(self, done: int, total: int) -> None:
        """Writes `done` of `total` chunks; the last one ends the line."""
        end = "\n" if done == total else ""
        sys.stderr.write(f"\rDeepFilterNet chunk {done}/{total}{end}")
        sys.stderr.flush()


class Cli:
    """Parses arguments and runs the matching command."""

    def __init__(self) -> None:
        """Defines the commands and their flags."""
        parser = argparse.ArgumentParser(
            prog="voiceclean",
            description="Noise removal (DeepFilterNet 3) and a voice EQ chain (FFmpeg).",
        )
        parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
        commands = parser.add_subparsers(dest="command", required=True)
        run = commands.add_parser(
            "run", help="Clean one audio or video file to a 32 bit float wav."
        )
        run.add_argument("source", type=Path)
        run.add_argument(
            "-o",
            "--output",
            type=Path,
            help="Defaults to <source>-clean.wav next to the source",
        )
        run.add_argument(
            "--loudnorm",
            action="store_true",
            help="Also normalize loudness to the config target (for the final mix)",
        )
        self._parser = parser

    def main(self, argv: Sequence[str] | None = None) -> int:
        """Runs the command and returns the process exit code."""
        args = self._parser.parse_args(argv)
        settings = SettingsLoader(args.config).load()
        output: Path = args.output or args.source.with_name(f"{args.source.stem}-clean.wav")
        pipeline = VoiceCleanPipeline(settings)
        report = pipeline.run(
            args.source,
            output,
            loudnorm=args.loudnorm,
            progress=ConsoleProgress(),
        )
        sys.stdout.write(f"{report.seconds:.2f} s -> {report.output}\n")
        return 0


def main() -> int:
    """Console script entry point."""
    return Cli().main()
