"""Speech enhancement with ClearerVoice-Studio (MossFormer2_SE_48K).

One wav in, one wav out, on the GPU. This is the optional alternative
to voiceclean kept from Studio (task P2.09): the base presets keep it
off, and a creator opts in per edit. Torch and ClearVoice are
imported lazily inside :func:`enhance_file`, so importing this
module (for example to generate bridge schemas) loads no ML stack.
"""

import contextlib
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Final

__all__ = [
    "CACHE_DIR",
    "DEFAULT_MODEL",
    "EnhanceReport",
    "enhance_file",
]

CACHE_DIR: Final = Path.home() / ".cache" / "sina-tools" / "voiceenhance"
"""Folder ClearVoice keeps its checkpoints in; never inside the repo."""

DEFAULT_MODEL: Final = "MossFormer2_SE_48K"
"""The only model the Studio test measured (see the tool README)."""


@dataclass(frozen=True)
class EnhanceReport:
    """What an enhancement run measured.

    Attributes:
        seconds: Wall time of the enhancement, model load included.
        peak_vram_gib: Peak GPU memory torch allocated, in GiB.
    """

    seconds: float
    peak_vram_gib: float


def enhance_file(source: Path, output: Path, model: str = DEFAULT_MODEL) -> EnhanceReport:
    """Enhance one wav file with ClearVoice and measure the run.

    ClearVoice keeps checkpoints in a relative ``checkpoints/``
    folder and downloads them there on the first run, so the work
    happens with the cache folder as the working directory. Both
    paths are resolved before that change, so relative caller paths
    keep pointing at the caller's folder.

    Args:
        source: Input wav file.
        output: Enhanced wav to write.
        model: ClearVoice model name, such as ``MossFormer2_SE_48K``.

    Returns:
        The measured wall time and peak VRAM of the run.

    Raises:
        FileNotFoundError: When ``source`` is not an existing file.
    """
    src = source.resolve()
    dst = output.resolve()
    if not src.is_file():
        msg = f"input not found: {src}"
        raise FileNotFoundError(msg)

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    with contextlib.chdir(CACHE_DIR):
        import torch  # type: ignore[import-not-found]
        from clearvoice import ClearVoice  # type: ignore[import-not-found]

        start = time.perf_counter()
        cv = ClearVoice(task="speech_enhancement", model_names=[model])
        enhanced = cv(input_path=str(src), online_write=False)
        cv.write(enhanced, output_path=str(dst))
        elapsed = time.perf_counter() - start

    if torch.cuda.is_available():
        peak_gib: float = float(torch.cuda.max_memory_allocated() / 2**30)
    else:
        peak_gib = 0.0
    return EnhanceReport(seconds=elapsed, peak_vram_gib=float(peak_gib))
