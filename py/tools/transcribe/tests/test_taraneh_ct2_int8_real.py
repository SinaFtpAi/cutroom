"""``@real`` acceptance measurement for taraneh-ct2-int8 (task P8.04).

This is the measurement the P8.04 acceptance names: on the same real
fixtures, the float CPU path and the int8 CTranslate2 engine both run,
and the test prints the word-error-rate delta and the decode-only and
end-to-end times for both paths before asserting the thresholds (WER
within 1 point of the float output, at least 2x speed on both
timings). An int8-only excerpt proves neither number, because the
forced aligner is common to both paths and dominates end-to-end time.

The test is skipped unless ``CUTWRIGHT_RUN_REAL_TRANSCRIBE=1`` is set,
so the normal suite never needs weights, a GPU, or the studio
fixtures. Until this test passes on a quiet machine, the bridge does
not route CPU runs to the int8 engine (see ``cutwright_node``).
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Sequence

    from transcribe.config import Settings

REAL_ENV = "CUTWRIGHT_RUN_REAL_TRANSCRIBE"
CHECKPOINT = "areffarhadi/Taraneh-WLarge"
CLIP_SECONDS = 30
FIXTURES_ROOT = Path(os.environ.get("CUTWRIGHT_FIXTURES", "/home/sina/projects/studio"))
REEL15_SOURCE = FIXTURES_ROOT / "creators/sina/reels/15-twenty-times-faster/footage/R15.MOV"
REEL15_REFERENCE = FIXTURES_ROOT / "creators/sina/reels/15-twenty-times-faster/transcripts/R15.json"
STORY_DIR = FIXTURES_ROOT / "creators/siavash/stories/01-first-story"
CLIP_CACHE = Path.home() / ".cache" / "cutwright" / "real" / "transcribe"


def _word_error_rate(reference: Sequence[str], candidate: Sequence[str]) -> float:
    """Returns the word error rate of ``candidate`` against ``reference``.

    Args:
        reference: Reference word sequence.
        candidate: Candidate word sequence being scored.

    Returns:
        Levenshtein edits over word sequences divided by reference
        length; an empty reference scores 0 for an empty candidate
        and 1 otherwise.
    """
    if not reference:
        return 0.0 if not candidate else 1.0
    # Two-row dynamic programme: the full matrix is needless memory for
    # a transcript-length sequence.
    previous = list(range(len(candidate) + 1))
    for ref_index, ref_word in enumerate(reference, start=1):
        current = [ref_index]
        for cand_index, cand_word in enumerate(candidate, start=1):
            current.append(
                min(
                    previous[cand_index] + 1,
                    current[cand_index - 1] + 1,
                    previous[cand_index - 1] + (ref_word != cand_word),
                )
            )
        previous = current
    return previous[-1] / len(reference)


@pytest.mark.parametrize(
    ("reference", "candidate", "expected"),
    [
        (("سلام", "دنیا"), ("سلام", "دنیا"), 0.0),
        (("a", "b", "c", "d"), ("a", "x", "c", "d"), 0.25),
        (("a", "b", "c"), ("a", "c"), 1 / 3),
        (("a", "c"), ("a", "b", "c"), 0.5),
        ((), (), 0.0),
        ((), ("a",), 1.0),
    ],
)
def test_word_error_rate_counts_edits(
    reference: tuple[str, ...], candidate: tuple[str, ...], expected: float
) -> None:
    """WER is edits per reference word, with empty-reference rules pinned."""
    assert _word_error_rate(reference, candidate) == pytest.approx(expected)


def _report(line: str) -> None:
    """Prints one measured line; the numbers are this test's published output."""
    print(line, flush=True)  # noqa: T201 the @real report is the deliverable


def _ensure_clip(source: Path, name: str) -> Path:
    """Trims ``source`` to the first 30 s of 16 kHz mono wav, once, in the real cache.

    Args:
        source: Real footage file to trim.
        name: Cache file name for the trimmed clip.

    Returns:
        The trimmed clip path.
    """
    CLIP_CACHE.mkdir(parents=True, exist_ok=True)
    clip = CLIP_CACHE / name
    if not clip.is_file():
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(source),
                "-t",
                str(CLIP_SECONDS),
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                str(clip),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
    return clip


def _stored_reference_words(path: Path) -> list[str]:
    """Reads the stored reference words that fall inside the trimmed clip.

    Args:
        path: Stored transcript JSON of the full take.

    Returns:
        Word texts starting before the clip length, in order.
    """
    document = json.loads(path.read_text(encoding="utf-8"))
    return [word["text"] for word in document["words"] if word["start"] < CLIP_SECONDS]


def _story_source() -> Path | None:
    """Finds the first story fixture media file, when this machine has it.

    Returns:
        The story source path, or None when the story footage is absent
        (the manifest records it missing on this machine).
    """
    for pattern in ("footage/*.MOV", "footage/*.mov", "audio/*.wav", "*.wav", "*.MOV"):
        hits = sorted(STORY_DIR.glob(pattern))
        if hits:
            return hits[0]
    return None


def _decode_seconds(clip: Path, settings: Settings) -> tuple[float, float]:
    """Times decode-only for the float and int8 decoders on the same clips.

    Args:
        clip: Trimmed real clip both decoders read.
        settings: Shipped settings (batch size, threads, cache folder).

    Returns:
        ``(float_seconds, int8_seconds)`` with model loading excluded.
    """
    from transcribe.audio import AudioLoader
    from transcribe.ct2model import Ct2Checkpoint
    from transcribe.engines.ct2decode import Ct2WhisperDecoder
    from transcribe.segmenter import SegmentPlanner
    from transcribe.vad import SileroDetector

    loader = AudioLoader()
    samples = loader.load(clip)
    segments = SegmentPlanner(settings.vad.max_segment_s, settings.vad.merge_gap_s).plan(
        SileroDetector(settings.vad, loader.sample_rate).detect(samples)
    )
    clips = [
        samples[int(span.start * loader.sample_rate) : int(span.end * loader.sample_rate)]
        for span in segments
    ]
    timings: list[float] = []
    for quantization in ("float16", "int8"):
        folder = Ct2Checkpoint(CHECKPOINT, settings.cache_dir, quantization).path
        decoder = Ct2WhisperDecoder(
            folder,
            "cpu",
            quantization,
            settings.taraneh.batch_size,
            threads=settings.taraneh.threads,
        )
        started = time.perf_counter()
        decoder.decode(clips)
        timings.append(time.perf_counter() - started)
        del decoder
    return timings[0], timings[1]


def _assert_acceptance(case: str, clip: Path, tmp_path: Path, reference: list[str] | None) -> None:
    """Runs both paths on one clip and asserts the P8.04 thresholds.

    Args:
        case: Fixture label printed with every number.
        clip: Trimmed real clip both engines transcribe.
        tmp_path: Folder for the two run outputs.
        reference: Stored reference words (reel 15), or None when no
            stored reference exists (story): the float run's own words
            on the same clip then become the reference.
    """
    from transcribe.cli import App
    from transcribe.config import DEFAULT_CONFIG, SettingsLoader

    settings = SettingsLoader(DEFAULT_CONFIG).load().model_copy(update={"device": "cpu"})
    app = App(settings)

    started = time.perf_counter()
    float_transcript = app.run(clip, tmp_path / "float.json", "taraneh")
    float_e2e = time.perf_counter() - started
    started = time.perf_counter()
    int8_transcript = app.run(clip, tmp_path / "int8.json", "taraneh-ct2-int8")
    int8_e2e = time.perf_counter() - started
    float_decode, int8_decode = _decode_seconds(clip, settings)

    float_words = [word.text for word in float_transcript.words]
    int8_words = [word.text for word in int8_transcript.words]
    if reference is None:
        reference = float_words
    wer_float = _word_error_rate(reference, float_words)
    wer_int8 = _word_error_rate(reference, int8_words)
    wer_delta = abs(wer_int8 - wer_float)
    wer_vs_float = _word_error_rate(float_words, int8_words)
    decode_ratio = float_decode / int8_decode if int8_decode > 0 else 0.0
    e2e_ratio = float_e2e / int8_e2e if int8_e2e > 0 else 0.0

    _report(f"[{case}] clip={clip.name} reference_words={len(reference)}")
    _report(f"[{case}] WER float={wer_float:.4f} int8={wer_int8:.4f} delta={wer_delta:.4f}")
    _report(f"[{case}] WER int8-vs-float-output={wer_vs_float:.4f}")
    _report(
        f"[{case}] decode float={float_decode:.1f}s int8={int8_decode:.1f}s"
        f" ratio={decode_ratio:.2f}x"
    )
    _report(f"[{case}] e2e float={float_e2e:.1f}s int8={int8_e2e:.1f}s ratio={e2e_ratio:.2f}x")

    assert float_words, f"{case}: the float path produced no words"
    assert int8_words, f"{case}: the int8 path produced no words"
    assert wer_delta <= 0.01, f"{case}: WER delta {wer_delta:.4f} exceeds 1 point"
    assert decode_ratio >= 2.0, f"{case}: decode ratio {decode_ratio:.2f}x is below 2x"
    assert e2e_ratio >= 2.0, f"{case}: end-to-end ratio {e2e_ratio:.2f}x is below 2x"


@pytest.mark.skipif(
    os.environ.get(REAL_ENV) != "1" or not REEL15_SOURCE.is_file(),
    reason="set CUTWRIGHT_RUN_REAL_TRANSCRIBE=1 with the reel 15 fixture present",
)
def test_int8_acceptance_on_reel15_real(tmp_path: Path) -> None:
    """Reel 15: int8 WER within 1 point of float and at least 2x faster, both timings."""
    clip = _ensure_clip(REEL15_SOURCE, "r15-first-30s.wav")
    reference = _stored_reference_words(REEL15_REFERENCE)
    _assert_acceptance("reel15", clip, tmp_path, reference)


@pytest.mark.skipif(
    os.environ.get(REAL_ENV) != "1" or _story_source() is None,
    reason="set CUTWRIGHT_RUN_REAL_TRANSCRIBE=1 with the story fixture footage present",
)
def test_int8_acceptance_on_story_real(tmp_path: Path) -> None:
    """Story fixture: int8 WER within 1 point of float and at least 2x faster, both timings."""
    source = _story_source()
    assert source is not None  # for the type checker; the skip above is the real gate
    clip = _ensure_clip(source, "story-first-30s.wav")
    # No stored story transcript exists on this machine, so the float
    # output on the same clip is the reference, as the task words it.
    _assert_acceptance("story", clip, tmp_path, None)
