"""Plain Whisper large-v3 through faster-whisper: the baseline for the bake off.

It is not tuned for Persian, but it often keeps English terms in Latin script, which is
exactly what the bake off checks against Taraneh.
"""

# The ML libraries ship without stubs (see the mypy overrides in
# pyproject.toml); this line keeps the workspace-root mypy run in step.
# mypy: disable-error-code="import-not-found"
from __future__ import annotations

from typing import TYPE_CHECKING

from transcribe.cudalibs import CublasPreloader
from transcribe.transcript import Word

if TYPE_CHECKING:
    from transcribe.audio import Samples
    from transcribe.config import WhisperSettings


class WhisperEngine:
    """Decodes clips in Persian with word timestamps."""

    def __init__(self, settings: WhisperSettings, device: str) -> None:
        """Loads the model (downloaded on first use)."""
        CublasPreloader().load()  # CTranslate2 needs CUDA 12 cuBLAS; torch ships CUDA 13
        from faster_whisper import WhisperModel  # noqa: PLC0415 optional dependency

        self._settings = settings
        compute = settings.compute_type if device == "cuda" else "auto"
        self._model = WhisperModel(settings.model, device=device, compute_type=compute)

    @property
    def name(self) -> str:
        """The engine id."""
        return "whisper"

    @property
    def model(self) -> str:
        """The model in use."""
        return self._settings.model

    def transcribe(self, clips: list[Samples]) -> list[tuple[Word, ...]]:
        """Decodes each clip on its own; speech detection already removed silence."""
        results: list[tuple[Word, ...]] = []
        for clip in clips:
            segments, _info = self._model.transcribe(
                clip,
                language="fa",
                beam_size=self._settings.beam_size,
                word_timestamps=True,
                vad_filter=False,
                condition_on_previous_text=False,
            )
            words = [
                Word(w.word.strip(), float(w.start), float(w.end))
                for segment in segments
                for w in segment.words or []
                if w.word.strip()
            ]
            results.append(tuple(words))
        return results
