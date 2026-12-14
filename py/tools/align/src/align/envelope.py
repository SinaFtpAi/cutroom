"""Flags words that start well after the voice envelope onset following a long pause.

The 2026-11-27 lesson (Studio EDITING_PLAYBOOK, client reel v2): the word
aligner ran about 0.5 s late after long pauses, so every anchor word must
be checked against the voice envelope before anything cuts or animates on
it. This check measures that envelope directly from the audio: short RMS
frames, a fixed silence threshold, and the first word at or after each
onset that follows a long silence. A word starting more than
[`LATE_THRESHOLD_SECONDS`][align.envelope.LATE_THRESHOLD_SECONDS] after the
onset earns one `CR-W5101` warning.
"""

# cutroom_py ships no py.typed marker (pyproject.toml points mypy at its
# source for the in-tool run); this line keeps the workspace-root run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import math
from typing import TYPE_CHECKING, Final

import numpy as np
import numpy.typing as npt
from cutroom_py.protocol import Finding, Location, Severity

from align.audio import AudioLoader

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

    from align.audio import Samples
    from align.transcript import WordEntry

__all__ = [
    "ENVELOPE_FINDING_CODE",
    "FRAME_SECONDS",
    "LATE_THRESHOLD_SECONDS",
    "LONG_PAUSE_SECONDS",
    "ONSET_SEARCH_SECONDS",
    "SILENCE_RMS_THRESHOLD",
    "check_word_onsets",
    "check_word_onsets_in_file",
    "load_samples",
]

ENVELOPE_FINDING_CODE: Final = "CR-W5101"
"""Finding code for a word placed late after a long pause (Lane A registers codes)."""

FRAME_SECONDS: Final = 0.01
"""Length of one envelope frame in seconds (10 ms RMS windows)."""

SILENCE_RMS_THRESHOLD: Final = 0.01
"""RMS at/above which a frame counts as voice (about -40 dBFS, the preset silence cut)."""

LONG_PAUSE_SECONDS: Final = 1.0
"""Silence before an onset that makes the following word worth checking, in seconds.

One second sits well past the 0.3-0.6 s gaps between spoken lines: only a
genuine pause lets the aligner drift, and only then is a late start
evidence rather than a soft consonant the envelope missed.
"""

LATE_THRESHOLD_SECONDS: Final = 0.3
"""How far after the envelope onset a word may start before it is flagged late (task P2.08)."""

ONSET_SEARCH_SECONDS: Final = 2.0
"""How far before a word's start the windowed check looks for its onset, in seconds.

The windowed check (`check_word_onsets_in_file`) decodes a window starting
[`LONG_PAUSE_SECONDS`][align.envelope.LONG_PAUSE_SECONDS] before this
search span, so an onset inside the span has at least a long pause of
pre-roll counted ahead of it. An onset more than this far before a word
is not flagged: the aligner drift this check exists to catch is a
fraction of a second, and searching further back would decode the
unchosen audio between chosen takes.
"""


def load_samples(path: Path) -> tuple[Samples, int]:
    """Decodes all of `path` to 16 kHz mono samples for the envelope check.

    Prefer `check_word_onsets_in_file`, which decodes only the windows
    around the words; this helper remains for callers that already hold
    samples or truly need the whole file.

    Args:
        path: Media file the aligner aligned against.

    Returns:
        The decoded samples and their sample rate.
    """
    loader = AudioLoader()
    return loader.load(path), loader.sample_rate


def check_word_onsets(
    words: Sequence[WordEntry],
    samples: Sequence[float] | Samples,
    sample_rate: int,
) -> list[Finding]:
    """Flags each word that starts over 0.3 s after the voice onset following a long pause.

    Words are taken in transcript order. For every envelope onset (the
    first voice frame after at least [`LONG_PAUSE_SECONDS`][align.envelope.LONG_PAUSE_SECONDS]
    of silence), the first word that overlaps or follows the onset is the
    candidate; it is flagged when its start is more than
    [`LATE_THRESHOLD_SECONDS`][align.envelope.LATE_THRESHOLD_SECONDS] after
    the onset. A word that starts before the onset absorbs it (a soft
    start the threshold crossed late) and is never flagged for it.

    This function runs past 50 lines on purpose: it is one pass over the
    envelope frames carrying the silence run, the onset and the word
    pointer together, and splitting it would thread that state through
    several helpers for no gain.

    Args:
        words: Aligned words in spoken order.
        samples: Mono audio samples the words were aligned against.
        sample_rate: Samples per second in `samples`.

    Returns:
        One `CR-W5101` warning finding per late word, in word order.
    """
    if not words or sample_rate <= 0 or len(samples) == 0:
        return []
    array: Samples = np.asarray(samples, dtype=np.float32)
    voice = _voice_frames(array, sample_rate)
    findings: list[Finding] = []
    flagged: set[int] = set()
    word_index = 0
    silence_frames = 0
    for frame_index, is_voice in enumerate(voice):
        if not is_voice:
            silence_frames += 1
            continue
        pause_seconds = silence_frames * FRAME_SECONDS
        silence_frames = 0
        if pause_seconds < LONG_PAUSE_SECONDS:
            continue
        onset_seconds = frame_index * FRAME_SECONDS
        word_index = _advance_past(words, word_index, onset_seconds)
        if word_index >= len(words) or word_index in flagged:
            continue
        candidate = words[word_index]
        late_by = candidate.start - onset_seconds
        # The 1e-9 slack keeps a word exactly at the threshold unflagged
        # despite binary floating-point (2.3 - 2.0 is 0.30000000000000027).
        if late_by <= LATE_THRESHOLD_SECONDS + 1e-9:
            continue
        flagged.add(word_index)
        findings.append(
            _late_finding(candidate, word_index, onset_seconds, late_by, pause_seconds)
        )
    return findings


def _late_finding(
    candidate: WordEntry,
    word_index: int,
    onset_seconds: float,
    late_by: float,
    pause_seconds: float,
) -> Finding:
    """Builds the one `CR-W5101` warning for a word placed late after a long pause."""
    return Finding(
        code=ENVELOPE_FINDING_CODE,
        severity=Severity.WARNING,
        message=(
            f"Word {candidate.text!r} starts {late_by:.2f} s after the voice "
            f"envelope onset at {onset_seconds:.2f} s, after {pause_seconds:.2f} s "
            "of silence."
        ),
        hint=(
            "Listen at the onset and check this word's time; the aligner can run "
            "late after long pauses."
        ),
        location=Location(seconds=candidate.start),
        data={
            "reason": "word-starts-after-envelope-onset",
            "word_text": candidate.text,
            "word_index": word_index,
            "onset_seconds": round(onset_seconds, 3),
            "word_start_seconds": candidate.start,
            "late_by_seconds": round(late_by, 3),
            "pause_seconds": round(pause_seconds, 3),
        },
    )


def check_word_onsets_in_file(
    words: Sequence[WordEntry],
    path: Path,
    *,
    loader: AudioLoader | None = None,
) -> list[Finding]:
    """Flags late words by decoding only a short window ending at each word.

    This is the bridge path (P8.05 fix round): alignment already decodes
    per segment, so the envelope check must not decode the whole take
    either. For every word, one window is decoded from
    [`LONG_PAUSE_SECONDS`][align.envelope.LONG_PAUSE_SECONDS] plus
    [`ONSET_SEARCH_SECONDS`][align.envelope.ONSET_SEARCH_SECONDS] before
    the word's start (floored to the 10 ms frame grid) to the word's end;
    overlapping windows merge, so continuous speech decodes once and
    chosen takes far apart never decode the audio between them. The scan
    then runs exactly as `check_word_onsets` does over the merged
    windows, keeping the word pointer across windows.

    Silence at a window's start is counted only within the window, so a
    counted pause never exceeds the real one: an onset inside the search
    span still counts its full long pause (the pre-roll is at least that
    long), while an onset whose silence began before the window can only
    be undercounted, never falsely promoted. The one semantic bound is
    the search span itself: an onset more than `ONSET_SEARCH_SECONDS`
    before a word is not flagged for that word.

    Args:
        words: Aligned words in spoken order.
        path: Media file the words were aligned against.
        loader: Window decoder to use. Defaults to a fresh `AudioLoader`;
            tests inject a fake that serves slices and fails on any
            whole-file decode.

    Returns:
        One `CR-W5101` warning finding per late word, in word order.
    """
    if not words:
        return []
    effective_loader = loader if loader is not None else AudioLoader()
    findings: list[Finding] = []
    flagged: set[int] = set()
    word_index = 0
    for window_start, window_end in _merged_word_windows(words):
        if window_end <= window_start:
            continue
        samples = effective_loader.load_window(path, window_start, window_end)
        if len(samples) == 0:
            continue
        voice = _voice_frames(np.asarray(samples, dtype=np.float32), effective_loader.sample_rate)
        silence_frames = 0
        for frame_index, is_voice in enumerate(voice):
            if not is_voice:
                silence_frames += 1
                continue
            pause_seconds = silence_frames * FRAME_SECONDS
            silence_frames = 0
            if pause_seconds < LONG_PAUSE_SECONDS:
                continue
            onset_seconds = window_start + frame_index * FRAME_SECONDS
            word_index = _advance_past(words, word_index, onset_seconds)
            if word_index >= len(words) or word_index in flagged:
                continue
            candidate = words[word_index]
            late_by = candidate.start - onset_seconds
            # Same 1e-9 slack as `check_word_onsets` for a word exactly at
            # the threshold.
            if late_by <= LATE_THRESHOLD_SECONDS + 1e-9:
                continue
            flagged.add(word_index)
            findings.append(
                _late_finding(candidate, word_index, onset_seconds, late_by, pause_seconds)
            )
    return findings


def _merged_word_windows(words: Sequence[WordEntry]) -> list[tuple[float, float]]:
    """Merges the per-word envelope windows into disjoint spans to decode.

    Each word contributes `[start - pre-roll, end]` with the pre-roll
    floored to the frame grid so window frames keep the full-file
    alignment. Overlapping contributions merge into one decode.

    Returns:
        Disjoint `(start, end)` spans in seconds, in chronological order.
    """
    pre_roll = LONG_PAUSE_SECONDS + ONSET_SEARCH_SECONDS
    spans: list[tuple[float, float]] = []
    for word in words:
        raw_start = max(0.0, word.start - pre_roll)
        # Floor to the frame grid (the epsilon keeps 47.5 s itself on-grid
        # despite binary floating-point) and round the product back to a
        # clean decimal so window bounds stay readable and stable.
        start = round(math.floor(raw_start / FRAME_SECONDS + 1e-9) * FRAME_SECONDS, 6)
        if spans and start <= spans[-1][1]:
            spans[-1] = (spans[-1][0], max(spans[-1][1], word.end))
        else:
            spans.append((start, word.end))
    return spans


def _advance_past(words: Sequence[WordEntry], word_index: int, onset_seconds: float) -> int:
    """Moves past words that end at or before `onset_seconds` (they spoke in earlier audio)."""
    while word_index < len(words) and words[word_index].end <= onset_seconds:
        word_index += 1
    return word_index


def _voice_frames(samples: Samples, sample_rate: int) -> npt.NDArray[np.bool_]:
    """Reduces samples to one voice/silence flag per 10 ms RMS frame."""
    frame_samples = max(1, round(FRAME_SECONDS * sample_rate))
    frame_count = len(samples) // frame_samples
    if frame_count == 0:
        empty: npt.NDArray[np.bool_] = np.zeros(0, dtype=bool)
        return empty
    trimmed = samples[: frame_count * frame_samples].reshape(frame_count, frame_samples)
    rms = np.sqrt(np.mean(trimmed.astype(np.float64) ** 2, axis=1))
    voice: npt.NDArray[np.bool_] = rms >= SILENCE_RMS_THRESHOLD
    return voice
