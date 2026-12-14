"""Tests for `align.backend`: the CTC trellis/backtrack/grouping and
`Wav2VecBackend.align_words` branches, all against a fake model.

The real model is covered by the @real reel-15 test in
`packages/nodes/test/align.real.test.ts`; here a hand-built emission
matrix (log probabilities over a 3-token vocabulary: blank 0, "a" 1,
"|" 2) drives the path code, so no weights or GPU are needed. The fake
model returns the same matrix as logits (batched, as transformers does),
and the backend instance is built without `__init__` so no weights load.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import numpy.typing as npt
import pytest
import torch

from align.backend import Wav2VecBackend, _backtrack, _merge_repeats, _trellis, _word_timings

BLANK = 0
FILLER = -20.0  # log probability of a token that never fires
STRONG = -0.1  # log probability of the token a frame is meant to say


def emission(frames: list[int]) -> torch.Tensor:
    """Builds one log-probability row per frame, strong on the frame's token."""
    rows = []
    for token in frames:
        row = [FILLER, FILLER, FILLER]
        row[token] = STRONG
        rows.append(row)
    return torch.tensor(rows)


def test_backtrack_recovers_the_spoken_token_order() -> None:
    # Frames say: blank, a, blank, |, blank, a  ->  path tokens a, |, a.
    matrix = emission([BLANK, 1, BLANK, 2, BLANK, 1])
    tokens = [1, 2, 1]

    path = _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK)

    assert path is not None
    assert [point.token_index for point in path] == [0, 0, 1, 1, 2]


def test_backtrack_fails_when_frames_cannot_cover_the_tokens() -> None:
    # One frame can carry at most one token change, so three tokens need
    # more frames than this emission has.
    matrix = emission([1, 1])
    tokens = [1, 2, 1]

    assert _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK) is None


def test_merge_repeats_means_the_score_over_a_characters_frames() -> None:
    matrix = emission([BLANK, 1, BLANK, 2, BLANK, 1])
    tokens = [1, 2, 1]
    path = _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK)
    assert path is not None

    segments = _merge_repeats(path, "a|a")

    assert [(seg.label, seg.start, seg.end) for seg in segments] == [
        ("a", 1, 3),
        ("|", 3, 5),
        ("a", 5, 6),
    ]
    assert all(seg.score > 0.8 for seg in segments)


def test_word_timings_span_first_to_last_char_and_average_char_scores() -> None:
    matrix = emission([BLANK, 1, BLANK, 2, BLANK, 1])
    tokens = [1, 2, 1]
    path = _backtrack(_trellis(matrix, tokens, BLANK), matrix, tokens, BLANK)
    assert path is not None
    segments = _merge_repeats(path, "a|a")

    timings = _word_timings(segments, window_start=10.0, window_duration=6.0, frame_count=6)

    assert len(timings) == 2
    assert (timings[0].start, timings[0].end) == (11.0, 13.0)
    assert (timings[1].start, timings[1].end) == (15.0, 16.0)
    assert all(timing.score is not None and timing.score > 0.8 for timing in timings)


class FakeModel:
    """Answers every window with one fixed batched emission matrix and counts calls."""

    def __init__(self, frames: list[int]) -> None:
        """Stores the emission for `frames` as (batch, frames, vocabulary) logits."""
        self._logits = emission(frames).unsqueeze(0)
        self.calls = 0
        self.last_dtype: torch.dtype | None = None

    def __call__(self, input_values: torch.Tensor) -> SimpleNamespace:
        """Records the call and returns the fixed logits."""
        self.calls += 1
        self.last_dtype = input_values.dtype
        return SimpleNamespace(logits=self._logits)


class FakeLoader:
    """Stands in for `AudioLoader`: records window requests, never decodes a whole file.

    `load_window` deliberately returns float64 samples: the backend must
    cast the window to float32 before the model sees it (the CPU engine
    runs float32, P8.05), whatever the decoder handed back.
    """

    def __init__(self, seconds: float = 12.5) -> None:
        """Remembers the fake file length and the requests made of it."""
        self._seconds = seconds
        self.duration_calls: list[Path] = []
        self.window_calls: list[tuple[Path, float, float]] = []

    def duration(self, path: Path) -> float:
        """Records the probe and returns the fake length."""
        self.duration_calls.append(path)
        return self._seconds

    def load_window(self, path: Path, start: float, end: float) -> npt.NDArray[np.float64]:
        """Records the window and returns silent float64 samples spanning it."""
        self.window_calls.append((path, start, end))
        return np.zeros(int((end - start) * 16_000), dtype=np.float64)


DICTIONARY = {"[pad]": 0, "a": 1, "|": 2}
AUDIO_PATH = Path("take.wav")


def bare_backend(frames: list[int], *, loaded: bool = True) -> tuple[Any, FakeModel, FakeLoader]:
    """Builds a `Wav2VecBackend` without loading weights, wired to a fake model.

    Args:
        frames: Token index each emission frame says.
        loaded: Whether the backend pretends `load_audio` already ran.

    Returns:
        The bare backend (as `Any`, since its private slots are set by hand),
        the fake model it calls and the fake loader behind it.
    """
    backend: Any = object.__new__(Wav2VecBackend)
    model = FakeModel(frames)
    loader = FakeLoader()
    backend._dictionary = DICTIONARY
    backend._blank_id = BLANK
    backend._device = torch.device("cpu")
    backend._model = model
    backend._loader = loader
    backend._audio_path = AUDIO_PATH if loaded else None
    return backend, model, loader


def test_align_words_with_an_empty_or_backwards_window_places_nothing() -> None:
    # A segment at or past the end of the audio clamps to `end <= start`.
    # That must place nothing (the aligner then flags the segment
    # unsupported and keeps its old times), never reach `load_window`,
    # whose empty-span error would crash the whole run.
    backend, model, loader = bare_backend([BLANK, 1, BLANK, 2, BLANK, 1])

    assert backend.align_words(["a", "a"], 2.0, 2.0) == [None, None]
    assert backend.align_words(["a"], 2.0, 1.0) == [None]
    assert model.calls == 0
    assert loader.window_calls == []


def test_align_words_places_words_with_the_fake_model() -> None:
    backend, model, _loader = bare_backend([BLANK, 1, BLANK, 2, BLANK, 1])

    timings = backend.align_words(["a", "a"], 0.0, 2.0)

    assert model.calls == 1
    assert [timing is not None for timing in timings] == [True, True]


def test_align_words_before_load_audio_raises() -> None:
    backend, _model, _loader = bare_backend([BLANK, 1], loaded=False)

    with pytest.raises(RuntimeError, match="load_audio must run before align_words"):
        backend.align_words(["a"], 0.0, 1.0)


def test_align_words_with_an_unknown_token_places_nothing_and_skips_the_model() -> None:
    backend, model, _loader = bare_backend([BLANK, 1, BLANK, 2, BLANK, 1])

    assert backend.align_words(["a", "ax"], 0.0, 2.0) == [None, None]
    assert model.calls == 0


def test_align_words_with_too_few_frames_for_the_tokens_places_nothing() -> None:
    backend, _model, _loader = bare_backend([1, 1])

    assert backend.align_words(["a", "a"], 0.0, 2.0) == [None, None]


def test_align_words_whose_path_covers_fewer_words_than_sent_places_nothing() -> None:
    # The second word is empty, so its delimiter is the last token: the
    # path yields one word group for two sent words, a count mismatch.
    backend, _model, _loader = bare_backend([BLANK, 1, BLANK, 2, BLANK, 1])

    assert backend.align_words(["a", ""], 0.0, 2.0) == [None, None]


def test_load_audio_probes_the_duration_and_remembers_the_path() -> None:
    backend, _model, loader = bare_backend([BLANK, 1], loaded=False)

    seconds = backend.load_audio(AUDIO_PATH)

    assert seconds == 12.5
    assert loader.duration_calls == [AUDIO_PATH]
    assert backend._audio_path == AUDIO_PATH


def test_align_words_decodes_only_the_requested_window_as_float32() -> None:
    backend, model, loader = bare_backend([BLANK, 1, BLANK, 2, BLANK, 1])

    backend.align_words(["a", "a"], 0.5, 2.5)

    assert loader.window_calls == [(AUDIO_PATH, 0.5, 2.5)]
    assert model.last_dtype == torch.float32
