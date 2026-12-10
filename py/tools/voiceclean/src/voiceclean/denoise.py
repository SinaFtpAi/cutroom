"""DeepFilterNet 3 noise removal, run chunk by chunk so a long take fits in memory."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from voiceclean.chunks import ChunkPlanner, OverlapAdder

if TYPE_CHECKING:
    from voiceclean.audio import Samples
    from voiceclean.config import DeepFilterSettings

ProgressCallback = Callable[[int, int], None]
"""Called with (chunks done, chunks total) after each enhanced chunk."""


@dataclass(frozen=True)
class _LoadedModel:
    """The network and the STFT state that ``df.enhance.enhance`` needs together.

    Both fields are typed ``Any`` because they are imported lazily:
    importing this module must not load torch or DeepFilterNet, so
    schema generation stays light (task P2.09 lead note).

    Attributes:
        network: The loaded DeepFilterNet network module instance.
        state: The STFT state belonging to ``network``.
    """

    network: Any
    state: Any


class DeepFilterDenoiser:
    """Runs DeepFilterNet over a take, one overlapping chunk at a time.

    The model is loaded on the first call to `enhance`, so building the object is cheap.
    """

    def __init__(self, settings: DeepFilterSettings, sample_rate: int) -> None:
        """Keeps the settings; nothing is loaded yet.

        Args:
            settings: DeepFilter settings from the voiceclean config.
            sample_rate: Rate the samples were decoded at, in Hz.
        """
        self._settings = settings
        self._sample_rate = sample_rate
        self._loaded: _LoadedModel | None = None

    def enhance(self, samples: Samples, progress: ProgressCallback | None = None) -> Samples:
        """Returns the denoised take, the same length as `samples`.

        Args:
            samples: Mono samples at the configured sample rate.
            progress: Called with (chunks done, chunks total) after each chunk.

        Returns:
            The denoised samples, reassembled from the chunk windows.
        """
        model = self._load()
        planner = ChunkPlanner(
            chunk_samples=round(self._settings.chunk_s * self._sample_rate),
            overlap_samples=round(self._settings.overlap_s * self._sample_rate),
        )
        windows = planner.plan(len(samples))
        outputs: list[Samples] = []
        for done, window in enumerate(windows, start=1):
            outputs.append(self._enhance_window(model, samples[window.start : window.end]))
            if progress is not None:
                progress(done, len(windows))
        return OverlapAdder().assemble(len(samples), windows, outputs)

    def _load(self) -> _LoadedModel:
        """Loads the pretrained model once and checks that it runs at our sample rate.

        Returns:
            The loaded network and its STFT state.
        """
        if self._loaded is None:
            from df.enhance import init_df  # type: ignore[import-not-found]
            from df.model import ModelParams  # type: ignore[import-not-found]

            network, state, _ = init_df(
                model_base_dir=self._settings.model,
                log_level=self._settings.log_level,
                log_file=None,
            )
            model_rate = ModelParams().sr
            if model_rate != self._sample_rate:
                msg = f"{self._settings.model} runs at {model_rate} Hz, not {self._sample_rate} Hz"
                raise ValueError(msg)
            self._loaded = _LoadedModel(network=network, state=state)
        return self._loaded

    def _enhance_window(self, model: _LoadedModel, window: Samples) -> Samples:
        """Enhances one window; the library delays the output and compensates for it.

        Args:
            model: The loaded network and STFT state.
            window: Mono samples of one chunk window.

        Returns:
            The enhanced samples, the same length as ``window``.
        """
        import torch  # type: ignore[import-not-found]
        from df.enhance import enhance

        audio = torch.from_numpy(np.ascontiguousarray(window)).unsqueeze(0)
        enhanced: Any = enhance(
            model.network,
            model.state,
            audio,
            pad=True,
            atten_lim_db=self._settings.attenuation_limit_db,
        )
        cleaned: Samples = enhanced.squeeze(0).numpy().astype(np.float32, copy=False)
        return cleaned
