"""DeepFilterNet 3 noise removal, run chunk by chunk so a long take fits in memory."""

from __future__ import annotations

import importlib
import sys
import types
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol

import numpy as np
import numpy.typing as npt

from voiceclean.chunks import ChunkPlanner, OverlapAdder

if TYPE_CHECKING:
    from voiceclean.audio import Samples
    from voiceclean.config import DeepFilterSettings

ProgressCallback = Callable[[int, int], None]
"""Called with (chunks done, chunks total) after each enhanced chunk."""


@dataclass(frozen=True)
class _AudioMetaData:
    """Minimal stand-in for the removed ``torchaudio.backend.common.AudioMetaData``.

    Attributes:
        sample_rate: Sample rate of the audio, in Hz.
        num_frames: Number of frames in the audio.
        num_channels: Number of channels in the audio.
        bits_per_sample: Bits per sample; 0 when it cannot be inferred.
        encoding: Sample encoding name, such as ``PCM_F``.
    """

    sample_rate: int
    num_frames: int
    num_channels: int
    bits_per_sample: int
    encoding: str


def _ensure_torchaudio_backend() -> None:
    """Registers a ``torchaudio.backend`` shim when torchaudio removed it.

    DeepFilterNet 0.5.6 does ``from torchaudio.backend.common import
    AudioMetaData`` in ``df/io.py``. torchaudio 2.9 moved that class to
    ``torchaudio.AudioMetaData`` and 2.11 dropped the ``backend``
    package altogether, so the import fails on Python 3.12 (torch
    2.1.2, which still has it, ships no 3.12 wheels). The class is
    only used as an annotation and as the return type of
    ``ta.info()`` — never constructed on our path, which feeds
    tensors straight to the model — so a stub dataclass carrying the
    documented fields is enough. When the real module exists
    (older torchaudio), nothing is registered.
    """
    if "torchaudio.backend.common" in sys.modules:
        return
    try:
        common = importlib.import_module("torchaudio.backend.common")
    except ModuleNotFoundError:
        common = None
    if common is not None and hasattr(common, "AudioMetaData"):
        return
    torchaudio = importlib.import_module("torchaudio")
    real_meta = getattr(torchaudio, "AudioMetaData", None)
    meta_type = real_meta if real_meta is not None else _AudioMetaData
    backend = types.ModuleType("torchaudio.backend")
    backend.__path__ = []  # mark as a package so submodule imports resolve
    common_module = types.ModuleType("torchaudio.backend.common")
    vars(common_module)["AudioMetaData"] = meta_type
    vars(backend)["common"] = common_module
    vars(torchaudio)["backend"] = backend
    sys.modules.setdefault("torchaudio.backend", backend)
    sys.modules["torchaudio.backend.common"] = common_module


class _TensorLike(Protocol):
    """The slice of a torch tensor this module touches.

    Returns:
        Broadcasting, squeezing and conversion back to numpy are all
        the enhance path needs; anything else stays inside
        DeepFilterNet.
    """

    def squeeze(self, dim: int) -> _TensorLike:
        """Return the tensor with one size-``dim`` axis removed.

        Args:
            dim: Axis to squeeze.

        Returns:
            The squeezed tensor.
        """
        ...

    def numpy(self) -> npt.NDArray[np.generic]:
        """Return the tensor as a numpy array.

        Returns:
            The underlying samples.
        """
        ...


class _EnhanceFunction(Protocol):
    """Signature of ``df.enhance.enhance`` as used here.

    Callable:
        network: Loaded DeepFilterNet network.
        state: STFT state belonging to ``network``.
        audio: One chunk tensor of shape ``[1, samples]``.
        pad: Pad for the STFT delay and trim back to the input length.
        atten_lim_db: Maximum noise attenuation, in dB.

    Returns:
        The enhanced chunk, same shape as ``audio``.
    """

    def __call__(
        self,
        network: _DfNetwork,
        state: object,
        audio: _TensorLike,
        *,
        pad: bool,
        atten_lim_db: float | None,
    ) -> _TensorLike:
        """Enhance one chunk tensor.

        Args:
            network: Loaded DeepFilterNet network.
            state: STFT state belonging to ``network``.
            audio: One chunk tensor of shape ``[1, samples]``.
            pad: Pad for the STFT delay and trim back.
            atten_lim_db: Maximum noise attenuation, in dB.

        Returns:
            The enhanced chunk, same shape as ``audio``.
        """
        ...


class _DfNetwork(Protocol):
    """The loaded DeepFilterNet network ``df.enhance.enhance`` calls.

    The real network is a torch ``nn.Module``; only its call
    signature (three spectrogram tensors in, an output tensor out)
    matters here, and the call itself happens inside
    ``df.enhance.enhance``, never directly from this module.
    """

    def __call__(self, *args: object, **kwargs: object) -> _TensorLike:
        """Run the network forward pass.

        Args:
            *args: Spectrogram features for one chunk.
            **kwargs: Keyword features for one chunk.

        Returns:
            The network output tensor.
        """
        ...


class _InitDfFunction(Protocol):
    """Signature of ``df.enhance.init_df`` as used here.

    Callable:
        model_base_dir: Where to find (or download) the model.
        log_level: Logging verbosity for the library.
        log_file: Optional log file; ``None`` keeps logs off disk.

    Returns:
        ``(network, state, suffix)``; the suffix is unused here.
    """

    def __call__(
        self, *, model_base_dir: str | None, log_level: str, log_file: str | None
    ) -> tuple[_DfNetwork, object, str]:
        """Load the pretrained model and its STFT state.

        Args:
            model_base_dir: Where to find (or download) the model.
            log_level: Logging verbosity for the library.
            log_file: Optional log file; ``None`` keeps logs off disk.

        Returns:
            ``(network, state, suffix)``; the suffix is unused here.
        """
        ...


@dataclass(frozen=True)
class _LoadedModel:
    """The network and the STFT state that ``df.enhance.enhance`` needs together.

    Both fields are typed by the narrow protocols above because the
    real objects are imported lazily: importing this module must not
    load torch or DeepFilterNet, so schema generation stays light
    (task P2.09 lead note).

    Attributes:
        network: The loaded DeepFilterNet network.
        state: The STFT state belonging to ``network``.
    """

    network: _DfNetwork
    state: object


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
            _ensure_torchaudio_backend()
            from df.enhance import init_df  # type: ignore[import-untyped]  # reason: no py.typed
            from df.model import ModelParams  # type: ignore[import-untyped]  # reason: no py.typed

            typed_init: _InitDfFunction = init_df
            network, state, _ = typed_init(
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
        import torch
        from df.enhance import enhance

        typed_enhance: _EnhanceFunction = enhance
        audio = torch.from_numpy(np.ascontiguousarray(window)).unsqueeze(0)
        enhanced_tensor = typed_enhance(
            model.network,
            model.state,
            audio,
            pad=True,
            atten_lim_db=self._settings.attenuation_limit_db,
        )
        cleaned: Samples = enhanced_tensor.squeeze(0).numpy().astype(np.float32, copy=False)
        return cleaned
