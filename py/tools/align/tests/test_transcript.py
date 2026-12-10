from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

import pytest
from pydantic import ValidationError

from align.transcript import TranscriptFile, TranscriptStore

if TYPE_CHECKING:
    from pathlib import Path


def sample_data() -> dict[str, Any]:
    return {
        "source": "take.wav",
        "engine": "taraneh",
        "model": "test",
        "duration": 5.0,
        "segments": [
            {
                "start": 1.0,
                "end": 2.0,
                "text": "سلام ایمان",
                "words": [
                    {"text": "سلام", "start": 1.0, "end": 1.4},
                    {"text": "ایمان", "start": 1.4, "end": 2.0},
                ],
            }
        ],
        "words": [
            {"text": "سلام", "start": 1.0, "end": 1.4},
            {"text": "ایمان", "start": 1.4, "end": 2.0},
        ],
    }


def test_a_transcribe_file_loads_with_flat_words_matching_the_segments(tmp_path: Path) -> None:
    path = tmp_path / "take.json"
    path.write_text(json.dumps(sample_data(), ensure_ascii=False), "utf-8")

    transcript = TranscriptStore().read(path)

    assert [word.text for word in transcript.words] == ["سلام", "ایمان"]
    assert transcript.words[0].score is None
    assert transcript.words[0].aligned is None


def test_the_written_file_keeps_persian_text_readable(tmp_path: Path) -> None:
    path = tmp_path / "out.json"
    transcript = TranscriptFile.model_validate(sample_data())

    TranscriptStore().write(transcript, path)

    text = path.read_text("utf-8")
    assert "سلام" in text
    assert "\\u" not in text


def test_a_flat_word_list_that_disagrees_with_the_segments_is_rejected() -> None:
    data = sample_data()
    data["words"][0]["end"] = 1.5

    with pytest.raises(ValidationError):
        TranscriptFile.model_validate(data)


def test_with_segments_rebuilds_the_flat_word_list() -> None:
    transcript = TranscriptFile.model_validate(sample_data())
    first_segment = transcript.segments[0]
    edited_word = first_segment.words[0].model_copy(update={"start": 1.1})
    edited_segment = first_segment.model_copy(
        update={"words": [edited_word, first_segment.words[1]]}
    )

    rebuilt = transcript.with_segments([edited_segment])

    assert rebuilt.words[0].start == 1.1
    assert rebuilt.words == [edited_word, first_segment.words[1]]
