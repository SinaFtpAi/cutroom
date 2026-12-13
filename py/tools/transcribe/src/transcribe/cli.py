"""Command line: `transcribe run` and `transcribe bakeoff`."""

from __future__ import annotations

import argparse
import sys
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING

from transcribe.audio import AudioLoader
from transcribe.config import DEFAULT_CONFIG, Settings, SettingsLoader
from transcribe.ct2model import convert_checkpoint, find_models_json, merge_model_record
from transcribe.glossary import Glossary
from transcribe.pipeline import Transcriber
from transcribe.segmenter import SegmentPlanner

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from transcribe.ct2model import ConversionRecord
    from transcribe.engines.base import Engine
    from transcribe.pipeline import Detector
    from transcribe.transcript import Transcript


class EngineFactory:
    """Builds the engine a settings file or a flag asks for."""

    def __init__(self, settings: Settings) -> None:
        """Keeps the settings the engines are built from."""
        self._settings = settings

    def build(self, name: str) -> Engine:
        """Returns a ready engine; heavy imports happen only here."""
        s = self._settings
        if name == "taraneh":
            from transcribe.engines.taraneh import TaranehEngine  # noqa: PLC0415

            return TaranehEngine(s.taraneh, s.device, s.cache_dir)
        if name == "taraneh-ct2-int8":
            from transcribe.engines.taraneh_ct2_int8 import TaranehCt2Int8Engine  # noqa: PLC0415

            return TaranehCt2Int8Engine(s.taraneh, s.device, s.cache_dir)
        if name == "whisper":
            from transcribe.engines.whisper import WhisperEngine  # noqa: PLC0415

            return WhisperEngine(s.whisper, s.device)
        msg = f"Unknown engine: {name}"
        raise ValueError(msg)


class App:
    """Wires settings, engines and the pipeline behind the CLI commands."""

    # Local engines run on this machine (GPU when present) and are compared by `bakeoff`.
    ENGINES = ("taraneh", "whisper")
    # Every engine `run` accepts: taraneh-ct2-int8 is the CPU decode of the
    # taraneh model, gemini is the cloud engine for machines without a GPU.
    ALL_ENGINES = (*ENGINES, "taraneh-ct2-int8", "gemini")

    def __init__(self, settings: Settings) -> None:
        """Builds the shared, engine independent parts once; the VAD waits for a local run."""
        self._settings = settings
        self._loader = AudioLoader()
        self._detector: Detector | None = None
        self._planner = SegmentPlanner(settings.vad.max_segment_s, settings.vad.merge_gap_s)
        self._glossary = Glossary.from_yaml(settings.glossary)
        self._engines = EngineFactory(settings)

    def run(self, source: Path, output: Path, engine: str, model: str | None = None) -> Transcript:
        """Transcribes one file with one engine and writes the JSON.

        Args:
            source: The audio or video file to transcribe.
            output: Where the JSON transcript is written.
            engine: The engine name (taraneh, whisper, or gemini).
            model: Optional model override; only the gemini engine accepts it.

        Returns:
            The transcript that was written.
        """
        if engine == "gemini":
            # Whole-file cloud call: no VAD, so torch is never imported on a GPU-less server.
            from transcribe.engines.gemini import GeminiTranscriber  # noqa: PLC0415

            gemini_settings = self._settings.gemini
            if model is not None:
                gemini_settings = gemini_settings.model_copy(update={"model": model})
            transcript = GeminiTranscriber(
                gemini_settings, self._loader, self._glossary
            ).transcribe(source)
        else:
            transcriber = Transcriber(
                self._loader,
                self._local_detector(),
                self._planner,
                self._engines.build(engine),
                self._glossary,
            )
            transcript = transcriber.run(source)
        transcript.write_json(output)
        return transcript

    def convert(
        self, quantization: str = "int8", models_json: Path | None = None
    ) -> ConversionRecord:
        """Converts the taraneh checkpoint and records its weights hash.

        The int8 engine resolves the checkpoint id through the pinned
        taraneh code, so the conversion and the engine can never
        disagree about which checkpoint they use. The record merges
        into ``scripts/models.json`` (found from this file, or at
        ``models_json`` when given) so the converted weights are
        verifiable against the repo.

        Args:
            quantization: CTranslate2 quantization; ``int8`` serves the
                taraneh-ct2-int8 engine.
            models_json: Explicit ``models.json`` path; when omitted
                the repo's file is found by walking up, and when none
                is found the record is only returned (the CLI prints
                it), never written to a guessed place.

        Returns:
            The conversion record with the ``model.bin`` sha256.
        """
        engine = self._engines.build("taraneh-ct2-int8")
        converted = convert_checkpoint(
            engine.model,
            self._settings.cache_dir,
            quantization,
            engine_id=engine.name,
        )
        # The weights changed neither licence nor node kind in conversion:
        # the record keeps the model card's MIT licence (see README) and
        # the transcribe node this tool serves.
        record = replace(converted, node="transcribe", licence="MIT")
        target = models_json if models_json is not None else find_models_json(Path(__file__))
        if target is not None:
            merge_model_record(target, record.to_dict())
        return record

    def _local_detector(self) -> Detector:
        """Builds the Silero VAD on first use; it needs the torch stack (the `local` extra)."""
        if self._detector is None:
            from transcribe.vad import SileroDetector  # noqa: PLC0415 heavy import

            self._detector = SileroDetector(self._settings.vad, self._loader.sample_rate)
        return self._detector

    def bakeoff(self, source: Path, out_dir: Path) -> Path:
        """Runs every engine on the same file and writes a side by side text report."""
        lines = [f"Bake off: {source.name}", ""]
        for engine in self.ENGINES:
            transcript = self.run(source, out_dir / f"{source.stem}.{engine}.json", engine)
            lines += [f"== {engine} ({transcript.model})", ""]
            lines += [
                f"[{seg.start:7.2f} {seg.end:7.2f}] {seg.text}" for seg in transcript.segments
            ]
            lines.append("")
        report = out_dir / f"{source.stem}.bakeoff.txt"
        report.write_text("\n".join(lines), "utf-8")
        return report


class Cli:
    """Parses arguments and runs the matching command."""

    def __init__(self, app_factory: Callable[[Settings], App] = App) -> None:
        """Defines the commands and their flags; `app_factory` builds the app per run."""
        self._app_factory = app_factory
        parser = argparse.ArgumentParser(
            prog="transcribe",
            description="Persian transcription with word timestamps, for the reels.",
        )
        parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
        commands = parser.add_subparsers(dest="command", required=True)
        run = commands.add_parser("run", help="Transcribe one audio or video file to JSON.")
        run.add_argument("source", type=Path)
        run.add_argument("-o", "--output", type=Path, help="Defaults to <source>.json")
        run.add_argument("--engine", choices=App.ALL_ENGINES, help="Overrides the config")
        run.add_argument("--model", help="Overrides gemini.model for this run (gemini engine only)")
        bake = commands.add_parser("bakeoff", help="Run every engine on one file and compare.")
        bake.add_argument("source", type=Path)
        bake.add_argument("-o", "--out-dir", type=Path, default=Path("bakeoff"))
        convert = commands.add_parser(
            "convert",
            help="Convert taraneh to CTranslate2 int8 in the cache; record its sha256.",
        )
        convert.add_argument("--quantization", choices=["int8"], default="int8")
        convert.add_argument(
            "--models-json",
            type=Path,
            help="models.json to record into; defaults to the repo's scripts/models.json",
        )
        self._parser = parser

    def main(self, argv: Sequence[str] | None = None) -> int:
        """Runs the command and returns the process exit code."""
        args = self._parser.parse_args(argv)
        settings = SettingsLoader(args.config).load()
        app = self._app_factory(settings)
        if args.command == "run":
            engine = args.engine or settings.engine
            # The model override lives in the gemini settings, so local engines cannot use it.
            if args.model and engine != "gemini":
                self._parser.error("--model only works with --engine gemini")
            output = args.output or args.source.with_suffix(".json")
            transcript = app.run(args.source, output, engine, model=args.model)
            sys.stdout.write(f"{len(transcript.words)} words -> {output}\n")
        elif args.command == "convert":
            record = app.convert(args.quantization, args.models_json)
            sys.stdout.write(
                f"{record.engine_id} {record.quantization} sha256 {record.sha256}"
                f" -> {record.model_dir}\n"
            )
        else:
            report = app.bakeoff(args.source, args.out_dir)
            sys.stdout.write(f"Report -> {report}\n")
        return 0


def main() -> int:
    """Console script entry point."""
    return Cli().main()
