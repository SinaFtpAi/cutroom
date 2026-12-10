"""Command line: `matte head` (head JSON from an alpha matte video)."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import TYPE_CHECKING

from matte.config import DEFAULT_CONFIG, SettingsLoader
from matte.head import HeadTrack

if TYPE_CHECKING:
    from collections.abc import Sequence


class Cli:
    """Parses arguments and runs the matching command."""

    def __init__(self) -> None:
        """Defines the commands and their flags."""
        parser = argparse.ArgumentParser(
            prog="matte",
            description="Head and shoulder tracking from an alpha matte video.",
        )
        parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
        commands = parser.add_subparsers(dest="command", required=True)

        head = commands.add_parser(
            "head", help="Print the head and shoulder JSON of an alpha video, frame by frame."
        )
        head.add_argument("alpha", type=Path)
        head.add_argument("-o", "--output", type=Path, help="Defaults to stdout.")

        self._parser = parser

    def main(self, argv: Sequence[str] | None = None) -> int:
        """Runs the command and returns the process exit code.

        Args:
            argv: Arguments without the program name. Defaults to sys.argv.

        Returns:
            0 on success.
        """
        args = self._parser.parse_args(argv)
        settings = SettingsLoader(args.config).load()

        text = HeadTrack.to_json(HeadTrack(settings.head).measure_video(args.alpha))
        if args.output is None:
            sys.stdout.write(text + "\n")
        else:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(text + "\n", "utf-8")
            sys.stdout.write(f"head JSON -> {args.output}\n")
        return 0


def main() -> int:
    """Console script entry point.

    Returns:
        The CLI exit code.
    """
    return Cli().main()
