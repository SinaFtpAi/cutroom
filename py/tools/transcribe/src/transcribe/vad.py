"""Speech detection with Silero VAD."""

# The ML libraries ship without stubs (see the mypy overrides in
# pyproject.toml); this line keeps the workspace-root mypy run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

from typing import TYPE_CHECKING

from transcribe.segmenter import Span

if TYPE_CHECKING:
    from transcribe.audio import Samples
    from transcribe.config import VadSettings


class SileroDetector:
    """Finds where speech is, so silence is never sent to the model.

    Skipping silence is what stops Whisper style models from inventing words in quiet
    stretches. The Silero model ships inside the pip package, so nothing is downloaded.
    """

    def __init__(self, settings: VadSettings, sample_rate: int) -> None:
        """Loads the Silero model."""
        from silero_vad import load_silero_vad  # noqa: PLC0415 heavy import, only when used

        self._settings = settings
        self._rate = sample_rate
        self._model = load_silero_vad()

    def detect(self, samples: Samples) -> list[Span]:
        """Returns the speech spans of `samples` in seconds."""
        import torch  # noqa: PLC0415 heavy import, only when used
        from silero_vad import get_speech_timestamps  # noqa: PLC0415

        stamps = get_speech_timestamps(
            torch.from_numpy(samples),
            self._model,
            sampling_rate=self._rate,
            threshold=self._settings.threshold,
            min_silence_duration_ms=self._settings.min_silence_ms,
            speech_pad_ms=self._settings.speech_pad_ms,
            return_seconds=True,
        )
        return [Span(float(stamp["start"]), float(stamp["end"])) for stamp in stamps]
