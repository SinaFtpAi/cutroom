"""Greedy Persian decoding of a converted Whisper checkpoint with CTranslate2.

The upstream Taraneh code has a CTranslate2 path too, but it hands ``generate`` a list of
NumPy arrays, which CTranslate2 4.x rejects (it needs one ``StorageView``). This decoder
uses the same settings (beam size 1, no timestamp tokens, at most 225 tokens), takes the
clips already in memory and keeps the model loaded between calls.
"""

# The ML libraries ship without stubs (see the mypy overrides in
# pyproject.toml); this line keeps the workspace-root mypy run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

    from transcribe.audio import Samples


class Ct2WhisperDecoder:
    """Turns 16 kHz clips into Persian text with a CTranslate2 Whisper model."""

    PROMPT = ("<|startoftranscript|>", "<|fa|>", "<|transcribe|>", "<|notimestamps|>")
    SAMPLE_RATE = 16_000
    MAX_TOKENS = 225

    def __init__(self, model_dir: Path, device: str, compute_type: str, batch_size: int) -> None:
        """Loads the model and its processor from the converted folder."""
        import ctranslate2  # noqa: PLC0415 optional dependency
        from transformers import WhisperProcessor  # noqa: PLC0415 heavy import

        self._ct2 = ctranslate2
        kind, index = self._resolve(device, ctranslate2.get_cuda_device_count())
        self._processor: Any = WhisperProcessor.from_pretrained(str(model_dir))
        self._prompt = self._processor.tokenizer.convert_tokens_to_ids(list(self.PROMPT))
        self._model: Any = ctranslate2.models.Whisper(
            str(model_dir),
            device=kind,
            device_index=index,
            compute_type=compute_type if kind == "cuda" else "float32",
        )
        self._batch = batch_size

    @staticmethod
    def _resolve(device: str, cuda_count: int) -> tuple[str, int]:
        if device == "auto":
            device = "cuda" if cuda_count > 0 else "cpu"
        if device.startswith("cuda"):
            return "cuda", int(device.split(":")[1]) if ":" in device else 0
        return "cpu", 0

    def decode(self, clips: list[Samples]) -> list[str]:
        """Returns one transcript per clip, in order."""
        import numpy as np  # noqa: PLC0415

        texts: list[str] = []
        for start in range(0, len(clips), self._batch):
            batch = clips[start : start + self._batch]
            features = self._processor.feature_extractor(
                batch, sampling_rate=self.SAMPLE_RATE, return_tensors="np"
            ).input_features
            view = self._ct2.StorageView.from_array(np.ascontiguousarray(features))
            results = self._model.generate(
                view,
                [self._prompt] * len(batch),
                beam_size=1,
                num_hypotheses=1,
                max_length=self.MAX_TOKENS,
                return_scores=False,
            )
            ids = [result.sequences_ids[0] for result in results]
            decoded = self._processor.tokenizer.batch_decode(ids, skip_special_tokens=True)
            texts += [text.strip() for text in decoded]
        return texts
