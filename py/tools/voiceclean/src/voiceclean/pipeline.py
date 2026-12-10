"""The voice cleanup chain: decode, DeepFilterNet, FFmpeg EQ, encode."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from voiceclean.audio import FfmpegAudio
from voiceclean.denoise import DeepFilterDenoiser
from voiceclean.filters import FilterChainBuilder

if TYPE_CHECKING:
    from pathlib import Path

    from voiceclean.config import Settings
    from voiceclean.denoise import ProgressCallback


@dataclass(frozen=True)
class CleanReport:
    """What a run produced.

    Attributes:
        output: The written wav.
        seconds: Duration of the cleaned audio.
        filter_graph: The FFmpeg filter string that was applied after DeepFilterNet.
    """

    output: Path
    seconds: float
    filter_graph: str


class VoiceCleanPipeline:
    """Runs one file through the approved chain, in order."""

    def __init__(self, settings: Settings) -> None:
        """Builds the parts; the DeepFilterNet model loads only when a run needs it."""
        self._settings = settings
        self._audio = FfmpegAudio()
        self._denoiser = DeepFilterDenoiser(settings.deepfilter, settings.output.sample_rate)

    def run(
        self,
        source: Path,
        output: Path,
        *,
        loudnorm: bool = False,
        progress: ProgressCallback | None = None,
    ) -> CleanReport:
        """Cleans `source` and writes `output`.

        Args:
            source: Any audio or video file FFmpeg can read.
            output: The wav to write; an existing file is replaced.
            loudnorm: Also normalize loudness, on top of the config setting.
            progress: Called with (chunks done, chunks total) during denoising.

        Raises:
            ValueError: If the output would overwrite the source.
        """
        if output.resolve() == source.resolve():
            msg = "The output must not be the source file"
            raise ValueError(msg)
        settings = self._settings
        samples = self._audio.read(source, settings.output.sample_rate)
        denoised = self._denoiser.enhance(samples, progress)
        loudnorm_settings = settings.loudnorm.model_copy(
            update={"enabled": settings.loudnorm.enabled or loudnorm}
        )
        graph = FilterChainBuilder(settings.filters, loudnorm_settings).build()
        self._audio.write(denoised, output, graph, settings.output)
        return CleanReport(
            output=output,
            seconds=len(denoised) / settings.output.sample_rate,
            filter_graph=graph,
        )
