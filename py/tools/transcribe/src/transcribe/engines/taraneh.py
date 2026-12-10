"""Taraneh-WLarge: Whisper large-v3 fine-tuned on about 1,560 hours of Persian.

Text comes from the model's own decoder (CTranslate2 when installed, else Transformers).
The CTranslate2 copy is made by ``transcribe.ct2model`` and decoded by ``ct2decode``,
because the upstream conversion expects a ``tokenizer.json`` the model repository does
not ship and the upstream CTranslate2 decode passes arguments CTranslate2 4.x rejects.
Word times come from the paper's forced alignment on the decoder's cross attention, with
the two heads the authors selected (about 38 ms mean error on FarsDat).

The code is used from its upstream repository, pinned to a reviewed commit, rather than
copied here, because the repository does not state a license for its code.
"""

# The ML libraries ship without stubs (see the mypy overrides in
# pyproject.toml); this line keeps the workspace-root mypy run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import importlib
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any

from transcribe.ct2model import Ct2Checkpoint
from transcribe.cudalibs import CublasPreloader
from transcribe.engines.ct2decode import Ct2WhisperDecoder
from transcribe.transcript import Word
from transcribe.wordtext import WordTextRestorer

if TYPE_CHECKING:
    from transcribe.audio import Samples
    from transcribe.config import TaranehSettings


class TaranehCheckout:
    """Keeps a local clone of the Taraneh code at the pinned commit."""

    def __init__(self, repo_url: str, commit: str, cache_dir: Path) -> None:
        """Takes the repository, the commit to pin and where to keep the clone."""
        self._url = repo_url
        self._commit = commit
        self._dir = cache_dir / "taraneh-code"

    def ensure(self) -> Path:
        """Clones or updates the repository, checks out the commit, makes it importable."""
        git = shutil.which("git")
        if git is None:
            msg = "git was not found on PATH."
            raise RuntimeError(msg)
        if not (self._dir / ".git").is_dir():
            self._dir.parent.mkdir(parents=True, exist_ok=True)
            self._run(git, "clone", "--quiet", self._url, str(self._dir))
        if self._head(git) != self._commit:
            self._run(git, "-C", str(self._dir), "fetch", "--quiet", "origin")
            self._run(git, "-C", str(self._dir), "checkout", "--quiet", self._commit)
        if str(self._dir) not in sys.path:
            sys.path.insert(0, str(self._dir))
        return self._dir

    def _head(self, git: str) -> str:
        # Fixed git arguments; the paths come from our own config, not from user input.
        out = subprocess.run(  # noqa: S603
            [git, "-C", str(self._dir), "rev-parse", "--short=7", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
        )
        return out.stdout.strip()

    @staticmethod
    def _run(git: str, *args: str) -> None:
        subprocess.run([git, *args], check=True)  # noqa: S603 fixed git arguments, no shell


class TaranehEngine:
    """Runs Taraneh ASR and its forced alignment on clips."""

    def __init__(self, settings: TaranehSettings, device: str, cache_dir: Path) -> None:
        """Prepares the pinned code; models load on first use."""
        TaranehCheckout(settings.repo_url, settings.commit, cache_dir).ensure()
        self._settings = settings
        self._device = device
        self._cache_dir = cache_dir
        self._ct2: Ct2WhisperDecoder | None = None
        self._ct2_checked = False
        self._models = importlib.import_module("taraneh.models")
        self._spec: dict[str, Any] = self._models.resolve_model(settings.model)
        self._aligner: Any = None

    @property
    def name(self) -> str:
        """The engine id."""
        return "taraneh"

    @property
    def model(self) -> str:
        """The checkpoint in use."""
        return str(self._spec["checkpoint"])

    def transcribe(self, clips: list[Samples]) -> list[tuple[Word, ...]]:
        """Decodes all clips in batches, then aligns each transcript to its clip."""
        texts = self._decode(clips)
        return [self._align(clip, text) for clip, text in zip(clips, texts, strict=True)]

    def _decode(self, clips: list[Samples]) -> list[str]:
        decoder = self._ct2_decoder()
        if decoder is not None:
            return decoder.decode(clips)
        return self._decode_transformers(clips)

    def _ct2_decoder(self) -> Ct2WhisperDecoder | None:
        """The CTranslate2 decoder when that backend is on and the conversion worked."""
        if not self._ct2_checked:
            self._ct2_checked = True
            if self._settings.backend != "transformers":
                CublasPreloader().load()
                converted = Ct2Checkpoint(
                    self.model, self._cache_dir, self._settings.compute_type
                ).ensure()
                if converted is not None:
                    self._ct2 = Ct2WhisperDecoder(
                        converted,
                        self._device,
                        self._settings.compute_type,
                        self._settings.batch_size,
                    )
                elif self._settings.backend == "ct2":
                    msg = "backend ct2 needs `uv sync --extra fast` and a working conversion."
                    raise RuntimeError(msg)
        return self._ct2

    def _decode_transformers(self, clips: list[Samples]) -> list[str]:
        import pandas as pd  # noqa: PLC0415 heavy import, only when used
        import soundfile  # noqa: PLC0415

        engine = importlib.import_module("taraneh.whisper_engine")
        with tempfile.TemporaryDirectory(prefix="transcribe-") as tmp:
            paths = []
            for index, clip in enumerate(clips):
                path = Path(tmp) / f"clip-{index:04d}.wav"
                soundfile.write(path, clip, 16_000)
                paths.append(str(path))
            texts: list[str] = engine.transcribe(
                pd.DataFrame({"path": paths, "text": [""] * len(paths)}),
                self.model,
                self._settings.batch_size,
                self._device,
                backend="transformers",
                compute_type=self._settings.compute_type,
            )
        return texts

    def _align(self, clip: Samples, text: str) -> tuple[Word, ...]:
        if not text.strip() or text == "ERROR":
            return ()
        forced = importlib.import_module("taraneh.forced_align")
        name = forced.fa_model_name(self._spec)
        if name is None:
            msg = f"{self._settings.model} has no forced alignment heads; use Taraneh-WLarge."
            raise RuntimeError(msg)
        heads = [tuple(head) for head in forced.paper_heads()[name]["heads"]]
        try:
            spans = self._align_units(clip, text, heads, "char")
        except ValueError:
            # Fast speech can hold more characters than the decoder's 448 positions;
            # subword units need far fewer, at slightly coarser word edges.
            spans = self._align_units(clip, text, heads, "subword")
        words = tuple(Word(str(s.word), float(s.start), float(s.end)) for s in spans)
        aligner = importlib.import_module("alignment.whisper_forced_align")
        return WordTextRestorer().restore(aligner.remove_punctuation(text).split(), words)

    def _align_units(
        self, clip: Samples, text: str, heads: list[tuple[int, ...]], unit: str
    ) -> Any:  # noqa: ANN401 upstream spans without type hints
        return self._load_aligner().align(
            clip,
            text,
            aligned_unit_type=unit,
            medfilt_width=3,
            resoftmax=False,
            heads=heads,
            sil_trim=True,
            energy_thr_db=-35.0,
        )

    def _load_aligner(self) -> Any:  # noqa: ANN401 upstream class without type hints
        if self._aligner is None:
            module = importlib.import_module("alignment.whisper_forced_align")
            device = None if self._device == "auto" else self._device
            self._aligner = module.WhisperForcedAligner(
                self.model, language="Persian", device=device
            )
        return self._aligner
