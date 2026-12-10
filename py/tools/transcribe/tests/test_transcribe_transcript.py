import json
from pathlib import Path

from transcribe.transcript import Segment, Transcript, Word


def test_json_has_segments_and_a_flat_word_list(tmp_path: Path) -> None:
    transcript = Transcript(
        source="take.wav",
        engine="fake",
        model="m",
        duration=3.14159,
        segments=(Segment(0.5, 1.5, (Word("سلام", 0.5, 0.91234), Word("WSL", 1.0, 1.5))),),
    )
    out = tmp_path / "t.json"
    transcript.write_json(out)
    data = json.loads(out.read_text("utf-8"))
    assert data["duration"] == 3.142
    assert data["segments"][0]["text"] == "سلام WSL"
    assert data["words"][0] == {"text": "سلام", "start": 0.5, "end": 0.912}
    assert "سلام" in out.read_text("utf-8")


def test_shifted_moves_both_edges() -> None:
    assert Word("a", 1, 2).shifted(10) == Word("a", 11, 12)
