"""Tests for transcript word times at the takepick boundary.

The align tool emits unplaced words with ``aligned: false``,
``zero_length: true``, ``confidence: null`` and ``start == end``; they
carry no usable time and must be filtered instead of aborting the
picker, while an unflagged collapsed or reversed word stays a
malformed transcript. Mirrors the TS boundary in
``packages/takes/src/boundaries.ts``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from takepick.config import TakepickError
from takepick.manifest import TranscriptWords


def load_words(tmp_path: Path, document: dict[str, object]) -> TranscriptWords:
    """Write one transcript document under ``tmp_path`` and read its words.

    Args:
        tmp_path: The per-test folder holding the transcript file.
        document: The transcript JSON object to write.

    Returns:
        The words read back from the file.
    """
    transcript_path = tmp_path / "transcript.json"
    transcript_path.write_text(
        json.dumps(document, ensure_ascii=False), encoding="utf-8"
    )
    return TranscriptWords.from_file(transcript_path)


@pytest.mark.parametrize(
    "flags",
    [
        pytest.param({"zero_length": True}, id="zero-length-flag"),
        pytest.param({"aligned": False}, id="unplaced-flag"),
        pytest.param(
            {"aligned": False, "zero_length": True, "confidence": None},
            id="align-tool-shape",
        ),
    ],
)
def test_flagged_zero_length_unplaced_words_are_filtered(
    tmp_path: Path, flags: dict[str, object]
) -> None:
    """A flagged word with no duration is dropped; timed words survive in order."""
    words = load_words(
        tmp_path,
        {
            "words": [
                {
                    "text": "سلام",
                    "start": 1.0,
                    "end": 1.4,
                    "aligned": True,
                    "zero_length": False,
                    "confidence": 0.9,
                },
                {"text": "ایمان", "start": 1.5, "end": 1.5, **flags},
                {"text": "دنیا", "start": 1.6, "end": 2.0},
            ]
        },
    )
    assert [word.text for word in words.within(0.0, 3.0)] == ["سلام", "دنیا"]
    assert words.excerpt(1.0, 2.0) == "سلام دنیا"


def test_flagged_unplaced_words_are_filtered_from_segments(tmp_path: Path) -> None:
    """Segment words follow the same rule as the flat top-level list."""
    words = load_words(
        tmp_path,
        {
            "segments": [
                {
                    "start": 0.0,
                    "end": 3.0,
                    "text": "سلام ایمان",
                    "words": [
                        {"text": "سلام", "start": 1.0, "end": 1.4},
                        {
                            "text": "ایمان",
                            "start": 1.5,
                            "end": 1.5,
                            "aligned": False,
                            "zero_length": True,
                        },
                    ],
                }
            ]
        },
    )
    assert [word.text for word in words.within(0.0, 3.0)] == ["سلام"]


@pytest.mark.parametrize(
    "start,end",
    [
        pytest.param(1.0, 1.0, id="unflagged-zero-length"),
        pytest.param(2.0, 1.0, id="unflagged-reversed"),
    ],
)
def test_unflagged_malformed_word_times_are_rejected(
    tmp_path: Path, start: float, end: float
) -> None:
    """A collapsed or reversed word without an unplaced flag is malformed input."""
    with pytest.raises(TakepickError, match="a word end must be after its start"):
        load_words(
            tmp_path,
            {"words": [{"text": "سلام", "start": start, "end": end}]},
        )


def test_flagged_word_with_impossible_times_is_still_rejected(tmp_path: Path) -> None:
    """The unplaced flag excuses only the missing duration, never negative times."""
    with pytest.raises(TakepickError, match="a word time is impossible"):
        load_words(
            tmp_path,
            {
                "words": [
                    {
                        "text": "ایمان",
                        "start": -0.5,
                        "end": -0.5,
                        "aligned": False,
                        "zero_length": True,
                    }
                ]
            },
        )
