from pathlib import Path

from conftest import FakeDetector, FakeEngine, FakeLoader
from transcribe.glossary import Glossary
from transcribe.pipeline import Transcriber
from transcribe.segmenter import SegmentPlanner, Span
from transcribe.transcript import Word


def test_offsets_words_to_file_time_and_applies_the_glossary(glossary_file: Path) -> None:
    engine = FakeEngine([(Word("پاورشل", 0.1, 0.5),), (Word("باز", 0.0, 0.4),)])
    transcriber = Transcriber(
        FakeLoader(seconds=10),
        FakeDetector([Span(1, 2), Span(5, 7)]),
        SegmentPlanner(max_segment_s=28, merge_gap_s=0.5),
        engine,
        Glossary.from_yaml(glossary_file),
    )
    transcript = transcriber.run(Path("take.mov"))
    assert transcript.source == "take.mov"
    assert transcript.duration == 10
    assert engine.clip_lengths == [1, 2]
    assert transcript.words == (Word("PowerShell", 1.1, 1.5), Word("باز", 5.0, 5.4))


def test_drops_segments_with_no_words(glossary_file: Path) -> None:
    transcriber = Transcriber(
        FakeLoader(seconds=4),
        FakeDetector([Span(0, 1), Span(2, 3)]),
        SegmentPlanner(max_segment_s=28, merge_gap_s=0.5),
        FakeEngine([(), (Word("الو", 0, 0.5),)]),
        Glossary.from_yaml(glossary_file),
    )
    assert len(transcriber.run(Path("x.wav")).segments) == 1


def test_silence_only_file_gives_an_empty_transcript(glossary_file: Path) -> None:
    transcriber = Transcriber(
        FakeLoader(seconds=2),
        FakeDetector([]),
        SegmentPlanner(max_segment_s=28, merge_gap_s=0.5),
        FakeEngine([]),
        Glossary.from_yaml(glossary_file),
    )
    assert transcriber.run(Path("x.wav")).segments == ()
