"""Command line: `align run` (aligned transcript) and `align stats` (word-time statistics)."""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path
from typing import TYPE_CHECKING

from align.aligner import TranscriptAligner
from align.backend import Wav2VecBackend
from align.config import DEFAULT_CONFIG, SettingsLoader
from align.stats import TranscriptStats
from align.transcript import TranscriptStore
from align.vocabulary import Vocabulary

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from align.config import Settings
    from align.contracts import AlignmentBackend

ALIGNED_SUFFIX = "-aligned.json"
MILLISECONDS_PER_SECOND = 1000
ERROR_EXIT_CODE = 1


class Cli:
    """Parses arguments and runs the matching command."""

    def __init__(
        self,
        backend_factory: Callable[[Settings], AlignmentBackend] = Wav2VecBackend,
    ) -> None:
        """Defines the commands and their flags. `backend_factory` builds the model."""
        self._backend_factory = backend_factory
        parser = argparse.ArgumentParser(
            prog="align",
            description="Forced alignment of known Persian text against audio.",
        )
        parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
        commands = parser.add_subparsers(dest="command", required=True)

        run = commands.add_parser(
            "run", help="Write the transcript with aligned word times and a score per word."
        )
        run.add_argument("audio", type=Path)
        run.add_argument("transcript", type=Path)
        run.add_argument(
            "-o",
            "--output",
            type=Path,
            help="Defaults to <transcript>-aligned.json next to the transcript.",
        )

        stats = commands.add_parser(
            "stats",
            help="Zero-length words, mean word length and the start-time change of two files.",
        )
        stats.add_argument("before", type=Path)
        stats.add_argument("after", type=Path)

        self._parser = parser

    def main(self, argv: Sequence[str] | None = None) -> int:
        """Runs the command and returns the process exit code."""
        args = self._parser.parse_args(argv)
        try:
            settings = SettingsLoader(args.config).load()
            if args.command == "run":
                return self._run(args, settings)
            return self._stats(args)
        except (OSError, ValueError) as error:
            sys.stderr.write(f"align: {error}\n")
            return ERROR_EXIT_CODE

    def _run(self, args: argparse.Namespace, settings: Settings) -> int:
        """Aligns the transcript against the audio and writes the result."""
        output: Path = args.output or args.transcript.with_name(
            f"{args.transcript.stem}{ALIGNED_SUFFIX}"
        )
        store = TranscriptStore()
        transcript = store.read(args.transcript)

        backend = self._backend_factory(settings)
        audio_seconds = backend.load_audio(args.audio)
        vocabulary = Vocabulary(
            backend.dictionary(),
            ignored=frozenset(settings.alignment.ignored_characters),
            stripped=frozenset(settings.alignment.strip_characters),
        )
        aligner = TranscriptAligner(settings.alignment, vocabulary, backend)

        started = time.perf_counter()
        result = aligner.align(transcript, audio_seconds)
        seconds = time.perf_counter() - started
        store.write(result.transcript, output)

        counts = result.counts
        sys.stdout.write(
            f"{counts.words} words: {counts.aligned} aligned, {counts.out_of_vocab} out of "
            f"vocabulary, {counts.unsupported} unsupported by the audio, {counts.not_placed} not "
            f"placed ({seconds:.1f} s) -> {output}\n"
        )
        return 0

    def _stats(self, args: argparse.Namespace) -> int:
        """Prints the word statistics of two transcript files and how far their starts moved."""
        store = TranscriptStore()
        before = store.read(args.before)
        after = store.read(args.after)
        stats = TranscriptStats()
        for path, transcript in ((args.before, before), (args.after, after)):
            summary = stats.summarize(transcript)
            mean_ms = summary.mean_length_seconds * MILLISECONDS_PER_SECOND
            sys.stdout.write(
                f"{path}: {summary.words} words, {summary.zero_length} zero-length, "
                f"mean word length {mean_ms:.1f} ms\n"
            )
        drift_ms = stats.mean_start_change(before, after) * MILLISECONDS_PER_SECOND
        sys.stdout.write(f"mean absolute start-time change: {drift_ms:.1f} ms\n")
        return 0


def main() -> int:
    """Console script entry point."""
    return Cli().main()
