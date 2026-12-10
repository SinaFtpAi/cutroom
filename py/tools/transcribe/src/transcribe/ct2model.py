"""A CTranslate2 copy of a Hugging Face Whisper checkpoint, converted once and cached.

The upstream Taraneh code converts with ``copy_files=["tokenizer.json", ...]``, but the
Taraneh-WLarge repository ships the slow tokenizer files (``vocab.json``, ``merges.txt``)
and no ``tokenizer.json``, so that conversion always fails and decoding falls back to the
slower Transformers path. Here the weights are converted without copying files, and the
processor (feature extractor and fast tokenizer) is saved next to them, which writes
``tokenizer.json``. The folder is then a complete checkpoint the upstream code accepts.
"""

# The ML libraries ship without stubs (see the mypy overrides in
# pyproject.toml); this line keeps the workspace-root mypy run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import shutil
import sys
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from pathlib import Path


class Converter(Protocol):
    """Writes a CTranslate2 model and its processor files into a folder."""

    def __call__(self, checkpoint: str, out_dir: Path, quantization: str) -> None:
        """Converts ``checkpoint`` into ``out_dir``."""
        ...


class TransformersWhisperConverter:
    """The real converter: CTranslate2's converter plus the saved Whisper processor."""

    def __call__(self, checkpoint: str, out_dir: Path, quantization: str) -> None:
        """Converts the weights, then saves the processor with a fast tokenizer."""
        from ctranslate2.converters import TransformersConverter  # noqa: PLC0415 optional
        from transformers import WhisperProcessor  # noqa: PLC0415 heavy import

        converter = TransformersConverter(checkpoint, load_as_float16=True)
        converter.convert(str(out_dir), quantization=quantization, force=True)
        processor = WhisperProcessor.from_pretrained(checkpoint)
        processor.save_pretrained(str(out_dir))
        # Newer Transformers fold the feature extractor into processor_config.json; the
        # separate file keeps the folder readable by older loaders and faster-whisper.
        processor.feature_extractor.save_pretrained(str(out_dir))


class Ct2Checkpoint:
    """Finds or makes the converted copy of one checkpoint under the cache folder."""

    REQUIRED = ("model.bin", "tokenizer.json", "preprocessor_config.json")

    def __init__(
        self,
        checkpoint: str,
        cache_dir: Path,
        quantization: str,
        converter: Converter | None = None,
    ) -> None:
        """Takes the Hugging Face id, the cache root and the stored weight precision."""
        self._checkpoint = checkpoint
        self._quantization = quantization
        self._converter = converter
        safe = checkpoint.replace("/", "--")
        self.path = cache_dir / "ct2" / f"{safe}-{quantization}"

    def is_complete(self) -> bool:
        """True when every file the decoder needs is in the folder."""
        return all((self.path / name).is_file() for name in self.REQUIRED)

    def ensure(self) -> Path | None:
        """Returns the converted folder, converting first if needed; None if that fails."""
        if self.is_complete():
            return self.path
        converter = self._converter or self._default_converter()
        if converter is None:
            return None
        partial = self.path.with_name(self.path.name + ".partial")
        shutil.rmtree(partial, ignore_errors=True)
        partial.parent.mkdir(parents=True, exist_ok=True)
        self._say(f"Converting {self._checkpoint} to CTranslate2 (one time) -> {self.path}")
        try:
            converter(self._checkpoint, partial, self._quantization)
        except Exception as exc:  # noqa: BLE001 any failure means: decode without CTranslate2
            self._say(f"CTranslate2 conversion failed ({exc}); using Transformers.")
            shutil.rmtree(partial, ignore_errors=True)
            return None
        shutil.rmtree(self.path, ignore_errors=True)
        partial.rename(self.path)
        return self.path if self.is_complete() else None

    @staticmethod
    def _say(message: str) -> None:
        print(message, file=sys.stderr)  # noqa: T201 progress note for a one time step

    @staticmethod
    def _default_converter() -> Converter | None:
        try:
            import ctranslate2  # noqa: F401, PLC0415 only checks that the extra is installed
        except ImportError:
            return None
        return TransformersWhisperConverter()
