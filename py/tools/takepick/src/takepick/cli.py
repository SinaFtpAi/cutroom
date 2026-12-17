"""The takepick command line: build, serve and read.

Run from the tool folder with ``uv run takepick ...``. The takes.yaml path may be absolute or
relative to the current folder.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Final

from takepick.choices import ChoicesStore, ChoicesTable
from takepick.clips import (
    ClipPruner,
    ClipRenderer,
    CommandRunner,
    ProxyProbe,
    SubprocessRunner,
)
from takepick.config import ConfigLoader, Line, Take, TakepickError, TakesConfig
from takepick.ghost import TakeScore, score_take
from takepick.manifest import Manifest, ManifestBuilder, ManifestLine, TranscriptWords
from takepick.page import PageWriter
from takepick.server import BIND_ADDRESS, PicksServer

EXIT_OK: Final[int] = 0
EXIT_FAILURE: Final[int] = 1
NO_CHOICES_MESSAGE: Final[str] = "no choices saved yet"
SCORE_HEADER: Final[str] = "line | take | score | coverage | silence | false start | reasons"


class TakepickCli:
    """Runs the three commands.

    Args:
        runner: Runs ffmpeg and ffprobe. Defaults to the real subprocess runner. Tests pass a
            fake so that no program is started.
    """

    def __init__(self, runner: CommandRunner | None = None) -> None:
        """Keep the runner and the config loader.

        Args:
            runner: Runs ffmpeg and ffprobe. Defaults to the real subprocess runner.
        """
        self._runner: CommandRunner = (
            runner if runner is not None else SubprocessRunner()
        )
        self._loader = ConfigLoader()

    def run(self, argv: Sequence[str]) -> int:
        """Parse the arguments and run one command.

        Args:
            argv: The arguments without the program name.

        Returns:
            The exit code: 0 on success, 1 on any error, which is printed to standard error.
        """
        arguments = self._parser().parse_args(list(argv))
        try:
            if arguments.command == "build":
                return self._build(
                    arguments.takes, clips=arguments.clips, prune=arguments.prune
                )
            if arguments.command == "serve":
                return self._serve(arguments.takes)
            if arguments.command == "score":
                return self._score(arguments.takes)
            return self._read(arguments.takes)
        except TakepickError as error:
            print(f"takepick: {error}", file=sys.stderr)
            return EXIT_FAILURE

    @staticmethod
    def _parser() -> argparse.ArgumentParser:
        """Build the argument parser with its three subcommands.

        Returns:
            The parser.
        """
        parser = argparse.ArgumentParser(
            prog="takepick",
            description="Pick the takes of a reel line by line, then read the saved choices.",
        )
        commands = parser.add_subparsers(
            dest="command", required=True, metavar="command"
        )

        build = commands.add_parser(
            "build", help="write the manifest and the page, and optionally the segments"
        )
        build.add_argument("takes", type=Path, help="the reel's takes.yaml")
        build.add_argument(
            "--clips", action="store_true", help="render every missing segment and poster"
        )
        build.add_argument(
            "--prune",
            action="store_true",
            help="delete segment files that no manifest uses",
        )

        serve = commands.add_parser(
            "serve", help="serve the page on 127.0.0.1 and save the choices"
        )
        serve.add_argument("takes", type=Path, help="the reel's takes.yaml")

        read = commands.add_parser("read", help="print the saved choices as a table")
        read.add_argument("takes", type=Path, help="the reel's takes.yaml")

        score = commands.add_parser(
            "score",
            help="score every take against its line with Persian-safe matching",
        )
        score.add_argument("takes", type=Path, help="the reel's takes.yaml")
        return parser

    def _build(self, takes: Path, *, clips: bool, prune: bool) -> int:
        """Write the manifest and the page, then optionally render and prune clips.

        Args:
            takes: The takes.yaml file.
            clips: Whether to render every missing clip and poster.
            prune: Whether to delete clip files that no manifest uses.

        Returns:
            The exit code.
        """
        config = self._loader.load(takes)
        manifest = self._manifest(config)
        config.work_dir.mkdir(parents=True, exist_ok=True)
        manifest.write(config.manifest_path)
        PageWriter().write(manifest, config.page_path)
        if clips:
            config.clips_dir.mkdir(parents=True, exist_ok=True)
            renderer = ClipRenderer(self._runner)
            for line in manifest.lines:
                renderer.render_line(line, config.proxy_path, config.clips_dir)
                print(self._ready_message(line), flush=True)
        if prune:
            for name in ClipPruner().prune(config.clips_dir, manifest):
                print(f"deleted {name}")
        return EXIT_OK

    def _serve(self, takes: Path) -> int:
        """Serve the page and save the choices until interrupted.

        Args:
            takes: The takes.yaml file.

        Returns:
            The exit code.

        Raises:
            TakepickError: If the port cannot be bound.
        """
        config = self._loader.load(takes)
        manifest = self._manifest(config)
        try:
            server = PicksServer(config, manifest, (BIND_ADDRESS, config.port))
        except OSError as error:
            raise TakepickError(
                f"cannot listen on {BIND_ADDRESS}:{config.port}: {error.strerror}"
            ) from error
        print(f"open http://{BIND_ADDRESS}:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
        return EXIT_OK

    def _read(self, takes: Path) -> int:
        """Print the saved choices as tables.

        Args:
            takes: The takes.yaml file.

        Returns:
            0 when choices were printed, 1 when none are saved yet.
        """
        config = self._loader.load(takes)
        store = ChoicesStore(config.choices_path)
        if not store.exists():
            print(NO_CHOICES_MESSAGE, file=sys.stderr)
            return EXIT_FAILURE
        print(ChoicesTable(config).render(store.load()))
        return EXIT_OK

    def _score(self, takes: Path) -> int:
        """Score every take against the line it belongs to and print one row per take.

        Args:
            takes: The takes.yaml file.

        Returns:
            The exit code: always 0 because scoring reads only local files.
        """
        config = self._loader.load(takes)
        words = TranscriptWords.from_file(config.transcript_path)
        rows = [SCORE_HEADER]
        for line in config.lines:
            rows.extend(self._score_line(line, words))
        width = max(len(row) for row in rows)
        divider = "-" * width
        print("\n".join([rows[0], divider, *rows[1:]]))
        return EXIT_OK

    @staticmethod
    def _score_line(line: Line, words: TranscriptWords) -> list[str]:
        """Return the score rows of every take of one line.

        Args:
            line: The line and its takes.
            words: The transcript words, for the excerpt and silence bounds.

        Returns:
            One readable table row per take, or a single row when the line has no takes.
        """
        if not line.takes:
            return [f"{line.id} | - | - | - | - | - | no takes"]
        return [
            TakepickCli._score_row(line, number, take, words)
            for number, take in enumerate(line.takes, start=1)
        ]

    @staticmethod
    def _score_row(
        line: Line, number: int, take: Take, words: TranscriptWords
    ) -> str:
        """Return one readable score row.

        Args:
            line: The line the take belongs to.
            number: The 1 based take number.
            take: The take to score.
            words: The transcript words.

        Returns:
            The row text.
        """
        excerpt = words.excerpt(take.start, take.end)
        spans = tuple(
            (word.start, word.end) for word in words.within(take.start, take.end)
        )
        result: TakeScore = score_take(
            line.script, excerpt, spans, take.start, take.end
        )
        reasons = ", ".join(result.reasons) or "clean"
        return (
            f"{line.id} | {number} | {result.score:.3f} | {result.coverage:.2f} | "
            f"{result.silence_score:.2f} | {result.repeated_prefix_words} | {reasons}"
        )

    def _manifest(self, config: TakesConfig) -> Manifest:
        """Read the proxy duration and the transcript, then build the manifest.

        Args:
            config: The validated takes.yaml.

        Returns:
            The manifest.
        """
        duration = ProxyProbe(self._runner).duration(config.proxy_path)
        words = TranscriptWords.from_file(config.transcript_path)
        return ManifestBuilder().build(config, words, duration)

    @staticmethod
    def _ready_message(line: ManifestLine) -> str:
        """Return the line that ``build --clips`` prints when a line's clips are ready.

        Args:
            line: The manifest line.

        Returns:
            The message.
        """
        if line.region is None:
            return f"{line.id}: no takes, nothing to render"
        return f"{line.id}: {len(line.takes)} takes + whole line ready"


def main(argv: Sequence[str] | None = None) -> int:
    """Run the takepick command line. This is the entry point of the installed script.

    Args:
        argv: The arguments without the program name. Defaults to the process arguments.

    Returns:
        The exit code.
    """
    return TakepickCli().run(sys.argv[1:] if argv is None else list(argv))
