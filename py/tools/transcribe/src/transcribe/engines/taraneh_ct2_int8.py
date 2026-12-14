"""Taraneh-WLarge decoded by CTranslate2 at int8 on the CPU (task P8.04).

This is the CPU path of the taraneh engine: the same checkpoint and the
same forced-alignment word times, but decoding runs through the int8
CTranslate2 copy made by `transcribe convert` instead of the float16
GPU-oriented copy. It exists so a machine without a GPU (constitution
C9: every node has a CPU path) gets a fast, memory-light decode without
giving up word timestamps. The pipeline still feeds it 16 kHz mono
clips from the VAD segments, and the transcript shape is unchanged.

The class reuses `TaranehEngine` for checkout, alignment and the
transformers fallback plumbing, and overrides only the decoder choice
and the engine name.

Checkpoint contract (one contract, decided for P8.04): like the float
path, the first decode auto-converts a missing checkpoint through
`Ct2Checkpoint.ensure()`. The explicit `transcribe convert` operation
is the way to make the same folder ahead of time and record its
sha256 in `scripts/models.json`; it is also the remedy to run when
auto-conversion fails. When no complete int8 checkpoint can be made
(`ensure()` returns None: CTranslate2 missing, conversion failed, or
the result incomplete), decoding raises `Int8CheckpointMissingError`
instead of falling back: silently decoding with another engine would
write a transcript that claims to be int8 when it is not.
"""

# The ML libraries ship without stubs (see the mypy overrides in
# pyproject.toml); this line keeps the workspace-root mypy run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

from typing import TYPE_CHECKING

from transcribe.ct2model import Ct2Checkpoint
from transcribe.engines.ct2decode import Ct2WhisperDecoder
from transcribe.engines.taraneh import TaranehEngine

if TYPE_CHECKING:
    from pathlib import Path

    from transcribe.config import TaranehSettings

INT8_QUANTIZATION = "int8"
"""CTranslate2 quantization of the converted checkpoint this engine loads."""


class Int8CheckpointMissingError(RuntimeError):
    """No complete taraneh-ct2-int8 checkpoint could be made for this run.

    The bridge handler catches this typed error and reports it as the
    registered CR-E2111 (missing or corrupt ML checkpoint) with this
    message and hint, instead of the generic CR-E2001 a bare
    `RuntimeError` would map to. It subclasses `RuntimeError` so CLI
    callers that already handle engine failures keep working.
    """

    MESSAGE = "taraneh-ct2-int8 needs its converted checkpoint, but creating it failed."
    """Finding message the bridge handler reports for a missing checkpoint."""

    HINT = "Run `transcribe convert` to create or repair the int8 checkpoint, then run again."
    """Finding hint the bridge handler reports for a missing checkpoint."""

    def __init__(self, message: str = MESSAGE) -> None:
        """Takes the message; the hint stays the class remedy above.

        Args:
            message: One sentence saying the int8 checkpoint is missing.
        """
        super().__init__(message)
        self.message = message
        self.hint = self.HINT


class TaranehCt2Int8Engine(TaranehEngine):
    """Runs Taraneh-WLarge with CTranslate2 int8 on the CPU, aligned word by word."""

    @staticmethod
    def int8_settings(settings: TaranehSettings) -> TaranehSettings:
        """Returns settings retargeted at the int8 CTranslate2 decoder.

        Args:
            settings: The configured taraneh settings.

        Returns:
            A copy with the ct2 backend and int8 compute type; the
            thread share and batch size carry over unchanged.
        """
        return settings.model_copy(update={"backend": "ct2", "compute_type": INT8_QUANTIZATION})

    def __init__(
        self,
        settings: TaranehSettings,
        device: str,  # noqa: ARG002 accepted for factory symmetry; see docstring
        cache_dir: Path,
    ) -> None:
        """Prepares CPU int8 decoding whatever device was requested.

        The int8 checkpoint is quantized for the CPU, so the requested
        device is intentionally ignored here: callers that want the GPU
        float16 path use the plain taraneh engine instead.

        Args:
            settings: The configured taraneh settings.
            device: Requested device; accepted for factory symmetry,
                always resolved to ``cpu``.
            cache_dir: Cache root holding the converted checkpoint.
        """
        super().__init__(self.int8_settings(settings), "cpu", cache_dir)

    @property
    def name(self) -> str:
        """The engine id written into transcripts."""
        return "taraneh-ct2-int8"

    def _ct2_decoder(self) -> Ct2WhisperDecoder:
        """Builds the int8 CPU decoder, converting the checkpoint first if needed.

        Auto-conversion follows the module checkpoint contract: a
        missing folder is converted by `ensure()` on first use, like
        the float path, and `transcribe convert` only pre-makes the
        folder (and records its hash) ahead of time.

        Returns:
            The loaded int8 decoder, cached between calls.

        Raises:
            Int8CheckpointMissingError: When `ensure()` cannot make a
                complete checkpoint; its hint names `transcribe convert`.
        """
        if not self._ct2_checked:
            self._ct2_checked = True
            converted = Ct2Checkpoint(self.model, self._cache_dir, INT8_QUANTIZATION).ensure()
            if converted is None:
                raise Int8CheckpointMissingError
            # No cuBLAS preload: the CPU decoder never opens CUDA libraries.
            self._ct2 = Ct2WhisperDecoder(
                converted,
                "cpu",
                INT8_QUANTIZATION,
                self._settings.batch_size,
                threads=self._settings.threads,
            )
        # A first call whose ensure() returned None raised above but left
        # _ct2_checked set, so a second call lands here with no decoder.
        # Re-raise the typed error: a bare RuntimeError would lose the
        # convert hint and reach the bridge as the generic CR-E2001.
        decoder = self._ct2
        if decoder is None:
            raise Int8CheckpointMissingError
        return decoder
