"""The wav2vec2 CTC alignment model, loaded through transformers and forced-aligned directly.

Studio reached the same model through whisperx (`load_align_model` and
`align`); whisperx 3.8.6 pins torch~=2.8.0, torchvision~=0.23.0 and
numpy>=2.1, which cannot resolve beside this workspace's torch 2.11 line
(see pyproject.toml), so the two calls are made here instead: the model
loads with `AutoModelForCTC`, and each window is placed with the CTC
trellis/backtrack forced alignment of the torchaudio tutorial
(https://pytorch.org/tutorials/intermediate/forced_alignment_with_torchaudio_tutorial.html),
which is the algorithm whisperx's aligner uses. Word times come out of
the same trellis frames, so they reproduce the whisperx-written files
(the @real reel-15 test pins that to 20 ms; the prototype matched to 0 ms).

Only characters the model's dictionary holds are ever sent here (the
aligner guarantees that), so unknown-token wildcards are not needed.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
import torch
from transformers import AutoModelForCTC, AutoTokenizer

from align.audio import AudioLoader
from align.contracts import WordTiming

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from pathlib import Path

    from align.config import Settings

# wav2vec2 models reject inputs shorter than their convolutional stride
# needs; whisperx pads short windows to this many samples before inference.
MIN_WAVEFORM_SAMPLES = 400

# Seconds are rounded to milliseconds on write (the transcript format), and
# character scores are rounded before a word score averages them, matching
# the files the whisperx backend wrote.
TIME_DECIMALS = 3


@dataclass(frozen=True)
class _PathPoint:
    """One frame of a backtracked alignment path."""

    token_index: int
    time_index: int
    # Frame-wise probability of the token (or blank) the path took here.
    score: float


@dataclass(frozen=True)
class _CharSegment:
    """The frames one character occupies on the alignment path."""

    label: str
    start: int
    end: int
    # Mean frame probability over the character's frames.
    score: float


class Wav2VecBackend:
    """Loads the wav2vec2 CTC model named in the settings and places words in audio windows."""

    def __init__(self, settings: Settings) -> None:
        """Loads the model named in the settings onto the configured device.

        Args:
            settings: Model name, cache directory and runtime device.
        """
        self._device = torch.device(settings.runtime.device)
        cache_dir = str(settings.model.cache_path)
        tokenizer = AutoTokenizer.from_pretrained(settings.model.name, cache_dir=cache_dir)
        self._dictionary: Mapping[str, int] = {
            char.lower(): code for char, code in tokenizer.get_vocab().items()
        }
        self._blank_id = self._find_blank_id()
        # float32 on every device (P8.05): the CPU engine is the default,
        # and pinning the dtype keeps CPU word times independent of a
        # checkpoint that might otherwise load as float16.
        model = AutoModelForCTC.from_pretrained(
            settings.model.name, cache_dir=cache_dir, dtype=torch.float32
        )
        self._model = model.to(self._device)
        self._model.eval()
        self._loader = AudioLoader()
        self._audio_path: Path | None = None

    def dictionary(self) -> Mapping[str, int]:
        """The model's token dictionary, as the tokenizer built it (lowercase keys)."""
        return self._dictionary

    def load_audio(self, path: Path) -> float:
        """Remembers the file to align against and probes its length in seconds.

        Only the segment windows the aligner asks for are decoded later
        (see `_emission`), so a transcript holding only the chosen takes
        never pays to decode the rest of a long take.

        Args:
            path: Media file to align against.

        Returns:
            Duration of the file in seconds.
        """
        self._audio_path = path
        return self._loader.duration(path)

    def align_words(
        self, words: Sequence[str], start: float, end: float
    ) -> list[WordTiming | None]:
        """Places `words`, in order, inside the audio window `start` to `end`.

        Args:
            words: Cleaned, dictionary-covered word texts from the aligner.
            start: Window start in seconds of the decoded audio.
            end: Window end in seconds of the decoded audio.

        Returns:
            One timing per word, or `None` for every word when the window
            cannot be aligned (empty or backwards, no path, or a word the
            path does not cover).
        """
        if self._audio_path is None:
            msg = "load_audio must run before align_words"
            raise RuntimeError(msg)
        if not words:
            return []
        if end <= start:
            # A segment at or past the end of the audio clamps to an empty
            # window. Place nothing instead of letting `load_window`
            # raise its empty-span error and lose every other segment;
            # the aligner's support check flags this segment unsupported.
            return [None] * len(words)
        tokens = self._tokens(words)
        if tokens is None:
            return [None] * len(words)
        emission = self._emission(start, end)
        trellis = _trellis(emission, tokens, self._blank_id)
        path = _backtrack(trellis, emission, tokens, self._blank_id)
        if path is None:
            return [None] * len(words)
        text_clean = "|".join(words)
        char_segments = _merge_repeats(path, text_clean)
        timings = _word_timings(char_segments, start, end - start, trellis.shape[0] - 1)
        if len(timings) != len(words):
            return [None] * len(words)
        placed: Sequence[WordTiming | None] = timings
        return list(placed)

    def _find_blank_id(self) -> int:
        """Returns the dictionary code of the pad token (the CTC blank), or 0."""
        for token in ("[pad]", "<pad>"):
            code = self._dictionary.get(token)
            if code is not None:
                return code
        return 0

    def _tokens(self, words: Sequence[str]) -> list[int] | None:
        """Maps the words to model token ids, joined by the ``|`` word delimiter.

        Returns `None` when a character is outside the dictionary, which
        the aligner normally prevents; the caller then places nothing.
        """
        tokens: list[int] = []
        for char in "|".join(words):
            code = self._dictionary.get(char.lower())
            if code is None:
                return None
            tokens.append(code)
        return tokens

    def _emission(self, start: float, end: float) -> torch.Tensor:
        """Runs the model on one window and returns per-frame log probabilities."""
        audio_path = self._audio_path
        if audio_path is None:
            msg = "load_audio must run before align_words"
            raise RuntimeError(msg)
        window = self._loader.load_window(audio_path, start, end)
        # Cast explicitly: the model runs float32 (P8.05), whatever dtype
        # the decoder returned.
        chunk = torch.from_numpy(np.ascontiguousarray(window, dtype=np.float32))
        if chunk.shape[0] < MIN_WAVEFORM_SAMPLES:
            chunk = torch.nn.functional.pad(chunk, (0, MIN_WAVEFORM_SAMPLES - chunk.shape[0]))
        with torch.inference_mode():
            logits = self._model(chunk.unsqueeze(0).to(self._device)).logits
        return torch.log_softmax(logits, dim=-1)[0].cpu()


def _trellis(emission: torch.Tensor, tokens: Sequence[int], blank_id: int) -> torch.Tensor:
    """Builds the CTC trellis scoring every frame/token prefix (torchaudio tutorial shape).

    Args:
        emission: Per-frame log probabilities, shape (frames, vocabulary).
        tokens: Token ids to align, in order.
        blank_id: Dictionary code of the CTC blank token.

    Returns:
        The trellis matrix, shape (frames + 1, tokens + 1); the +1 borders
        are the start-of-sentence token and the leading dummy frame.
    """
    num_frame = emission.shape[0]
    num_tokens = len(tokens)
    trellis = torch.empty((num_frame + 1, num_tokens + 1))
    trellis[0, 0] = 0
    trellis[1:, 0] = torch.cumsum(emission[:, blank_id], 0)
    trellis[0, -num_tokens:] = -float("inf")
    trellis[-num_tokens:, 0] = float("inf")
    token_tensor = torch.as_tensor(tokens)
    for frame in range(num_frame):
        trellis[frame + 1, 1:] = torch.maximum(
            # Score for staying at the same token (emitting blank here).
            trellis[frame, 1:] + emission[frame, blank_id],
            # Score for changing to the next token.
            trellis[frame, :-1] + emission[frame, token_tensor],
        )
    return trellis


def _backtrack(
    trellis: torch.Tensor,
    emission: torch.Tensor,
    tokens: Sequence[int],
    blank_id: int,
) -> list[_PathPoint] | None:
    """Walks the best trellis path back to the start, or returns `None` when it never arrives.

    Args:
        trellis: Matrix from [`_trellis`][align.backend._trellis].
        emission: Per-frame log probabilities the trellis was built from.
        tokens: Token ids the trellis aligns.
        blank_id: Dictionary code of the CTC blank token.

    Returns:
        One point per path frame in time order, or `None` when the path
        runs out of frames before covering every token.
    """
    token_index = trellis.shape[1] - 1
    start_frame = int(torch.argmax(trellis[:, token_index]).item())
    path: list[_PathPoint] = []
    for frame in range(start_frame, 0, -1):
        stayed = trellis[frame - 1, token_index] + emission[frame - 1, blank_id]
        changed = trellis[frame - 1, token_index - 1] + emission[frame - 1, tokens[token_index - 1]]
        took_token = bool(changed > stayed)
        token_at_frame = tokens[token_index - 1] if took_token else blank_id
        prob = emission[frame - 1, token_at_frame].exp().item()
        path.append(_PathPoint(token_index - 1, frame - 1, float(prob)))
        if took_token:
            token_index -= 1
            if token_index == 0:
                break
    else:
        return None
    path.reverse()
    return path


def _merge_repeats(path: Sequence[_PathPoint], transcript: str) -> list[_CharSegment]:
    """Merges consecutive path frames of one token into a character segment.

    Args:
        path: Backtracked points in time order.
        transcript: The aligned text; token indexes point into it.

    Returns:
        One segment per token the path visits, with its mean frame score.
    """
    segments: list[_CharSegment] = []
    first = 0
    second = 0
    while first < len(path):
        while second < len(path) and path[first].token_index == path[second].token_index:
            second += 1
        score = sum(path[k].score for k in range(first, second)) / (second - first)
        segments.append(
            _CharSegment(
                label=transcript[path[first].token_index],
                start=path[first].time_index,
                end=path[second - 1].time_index + 1,
                score=score,
            )
        )
        first = second
    return segments


def _word_timings(
    char_segments: Sequence[_CharSegment],
    window_start: float,
    window_duration: float,
    frame_count: int,
) -> list[WordTiming]:
    """Groups character segments into word timings at the ``|`` delimiters.

    A word spans its first character's start frame to its last character's
    end frame; frame indexes map to seconds by the window duration over
    the trellis frame count, as the whisperx aligner scaled them. The
    word score is the mean of its (rounded) character scores.

    Args:
        char_segments: Merged character segments, delimiters included.
        window_start: Window start in seconds.
        window_duration: Window length in seconds.
        frame_count: Trellis frames minus one, the time axis length.

    Returns:
        One timing per word the delimiters separate.
    """
    ratio = window_duration / frame_count if frame_count else 0.0
    timings: list[WordTiming] = []
    current: list[_CharSegment] = []
    groups: list[list[_CharSegment]] = []
    for segment in char_segments:
        if segment.label == "|":
            if current:
                groups.append(current)
                current = []
        else:
            current.append(segment)
    if current:
        groups.append(current)
    for group in groups:
        word_start = round(min(item.start for item in group) * ratio + window_start, TIME_DECIMALS)
        word_end = round(max(item.end for item in group) * ratio + window_start, TIME_DECIMALS)
        word_score = round(
            sum(round(item.score, TIME_DECIMALS) for item in group) / len(group),
            TIME_DECIMALS,
        )
        timings.append(WordTiming(start=word_start, end=word_end, score=word_score))
    return timings
