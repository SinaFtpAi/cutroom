"""Tests for the pure clip-finder logic (task P14.10, feature F-146).

The finder ports Studio's ``shorts.py`` candidate selection to the
Cutroom bridge shape: windows over sentence units of an aligned
transcript, scored on a five-part rubric, with word-safe padded
edges, greedy non-overlap selection, and frame bounds derived from
the requested frame rate. Every test builds its transcript in code,
so no media program or machine state is involved.
"""

import pytest

from clips.find import ClipFindSettings, find_clips


def _make_words(
    text: str,
    start: float,
    *,
    step: float = 0.45,
    gap: float = 0.05,
    confidence: float = 0.92,
) -> tuple[list[dict[str, object]], float]:
    """Build aligned word entries with deterministic spacing.

    Words carry ``confidence``, the key the Cutroom align tool emits
    (``cutroom_node._word_document`` maps its internal ``score`` to
    ``confidence``), so fixtures match a real aligned transcript.

    Args:
        text: Space-separated tokens to lay out.
        start: First word start in seconds.
        step: Seconds each word spans.
        gap: Silence between consecutive words in seconds.
        confidence: Alignment confidence stamped on every word.

    Returns:
        The word entries and the cursor just past the last word.
    """
    words: list[dict[str, object]] = []
    cursor = start
    for token in text.split():
        end = round(cursor + step, 3)
        words.append(
            {
                "text": token,
                "start": round(cursor, 3),
                "end": end,
                "confidence": confidence,
                "aligned": True,
            }
        )
        cursor = round(end + gap, 3)
    return words, cursor


def _strong_transcript() -> dict[str, object]:
    """Build a transcript with three strong standalone moments.

    Returns:
        A transcribe/align shaped transcript dict.
    """
    topics = [
        (
            "Why does your deploy fail at midnight? Here is the 3 step check that "
            "catches 90 percent of bad releases before production."
        ),
        (
            "Stop copying config files by hand! Let me show how 1 shared manifest "
            "keeps 4 environments identical every single day."
        ),
        (
            "How did we cut render time from 40 minutes to 6 minutes? We stopped "
            "decoding 4K streams twice and cached keyframes."
        ),
    ]
    segments: list[dict[str, object]] = []
    all_words: list[dict[str, object]] = []
    cursor = 1.0
    for topic in topics:
        full_text = (
            f"{topic} This saves hours of debugging. You can verify it in 10 seconds. "
            "Every engineer runs into this exact problem when shipping fast. "
            "Measure the baseline first, change one variable at a time, and keep the proof."
        )
        words, cursor = _make_words(full_text, cursor)
        segments.append(
            {
                "start": words[0]["start"],
                "end": words[-1]["end"],
                "text": full_text,
                "words": words,
            }
        )
        all_words.extend(words)
        cursor += 3.5
    return {
        "source": "long-talk.mov",
        "duration": round(cursor + 2.0, 3),
        "segments": segments,
        "words": all_words,
    }


def _ten_minute_transcript() -> dict[str, object]:
    """Build a synthetic 10-minute aligned transcript.

    Sentences of eight words repeat with a pause; every eighth
    sentence opens with a hook question so strong windows exist.

    Returns:
        A transcript dict spanning about 600 seconds.
    """
    segments: list[dict[str, object]] = []
    all_words: list[dict[str, object]] = []
    cursor = 1.0
    sentence_index = 0
    while cursor < 590.0:
        if sentence_index % 8 == 0:
            text = "Why does this keep happening in production every single week?"
        else:
            text = "We measured the baseline again and changed one variable at a time."
        words, cursor = _make_words(text, cursor)
        segments.append(
            {
                "start": words[0]["start"],
                "end": words[-1]["end"],
                "text": text,
                "words": words,
            }
        )
        all_words.extend(words)
        cursor += 1.5
        sentence_index += 1
    return {
        "source": "ten-minutes.mov",
        "duration": round(cursor + 2.0, 3),
        "segments": segments,
        "words": all_words,
    }


def _stamp_word_alignment(
    transcript: dict[str, object],
    value: float,
    *,
    legacy_score_key: bool = False,
) -> None:
    """Rewrite every word's alignment support in place.

    Args:
        transcript: A transcript built by a fixture helper above.
        value: The confidence (or legacy score) every word receives.
        legacy_score_key: Stamp ``score`` instead of ``confidence``,
            the Studio shape the finder still accepts as a fallback.
    """
    segments = transcript["segments"]
    assert isinstance(segments, list)
    for segment in segments:
        assert isinstance(segment, dict)
        words = segment["words"]
        assert isinstance(words, list)
        for word in words:
            assert isinstance(word, dict)
            word.pop("confidence", None)
            word.pop("score", None)
            word["score" if legacy_score_key else "confidence"] = value


def test_low_confidence_align_words_are_rejected_by_alignment_gate() -> None:
    """Align-shaped words with low ``confidence`` fail the 0.35 gate.

    The strong fixture would select three clips at ``confidence``
    0.92; reading ``score`` instead (absent here) would default the
    sentence mean to 1.0 and select them anyway, so this test fails
    without the finder reading ``confidence`` first.
    """
    transcript = _strong_transcript()
    _stamp_word_alignment(transcript, 0.12)
    manifest = find_clips(transcript)
    assert manifest["candidates"] == []
    assert any(
        "low alignment support" in item["reason"] for item in manifest["rejected"]
    )


def test_legacy_score_words_still_feed_alignment_gate() -> None:
    """Studio-shaped ``score`` words still feed the alignment gate.

    The fallback keeps older transcripts working: strong text
    stamped with a low legacy ``score`` is rejected for low
    alignment support, exactly like the align shape.
    """
    transcript = _strong_transcript()
    _stamp_word_alignment(transcript, 0.12, legacy_score_key=True)
    manifest = find_clips(transcript)
    assert manifest["candidates"] == []
    assert any(
        "low alignment support" in item["reason"] for item in manifest["rejected"]
    )


def test_strong_transcript_yields_three_nonoverlapping_clips_on_phrase_edges() -> None:
    """Three strong moments yield three clips inside the length window.

    Every cut edge lands outside every word, candidates never
    overlap, and each carries score, hook score, reason and crops.
    """
    transcript = _strong_transcript()
    segments = transcript["segments"]  # type: ignore[attr-defined]
    face_track = {
        "tracks": [
            {
                "start": 0.0,
                "end": segments[0]["end"] + 1.0,
                "type": "talking_head",
                "confidence": 0.95,
            },
            {
                "start": segments[1]["start"] - 1.0,
                "end": segments[1]["end"] + 1.0,
                "type": "screen",
                "confidence": 0.95,
            },
            {
                "start": segments[2]["start"] - 1.0,
                "end": transcript["duration"],  # type: ignore[arg-type]
                "type": "uncertain",
                "confidence": 0.5,
            },
        ]
    }
    manifest = find_clips(transcript, face_track)  # type: ignore[arg-type]
    candidates = manifest["candidates"]
    assert len(candidates) == 3
    words = transcript["words"]  # type: ignore[attr-defined]
    for index, clip in enumerate(candidates):
        assert 25.0 <= clip["durationSeconds"] <= 50.0
        assert clip["result"] == "selected"
        assert clip["score"] >= 0.5
        assert 0.0 < clip["hookScore"] <= 1.0
        assert "hook=" in clip["reason"]
        assert clip["hookWindow"]["startSeconds"] >= clip["startSeconds"]
        assert clip["hookWindow"]["endSeconds"] <= clip["endSeconds"]
        assert clip["startFrame"] == round(clip["startSeconds"] * 30)
        assert clip["endFrame"] == round(clip["endSeconds"] * 30)
        assert clip["sentences"]
        assert clip["sentences"][0]["startSeconds"] >= clip["startSeconds"]
        assert clip["sentences"][-1]["endSeconds"] <= clip["endSeconds"] + 0.001
        if index > 0:
            assert clip["startSeconds"] >= candidates[index - 1]["endSeconds"]
        for word in words:
            assert not word["start"] < clip["startSeconds"] < word["end"]
            assert not word["start"] < clip["endSeconds"] < word["end"]
    assert candidates[0]["selectedCrop"] == "face-track 9:16"
    assert candidates[1]["selectedCrop"] == "full-frame fit"
    assert candidates[2]["selectedCrop"] == "editor-override-needed"
    assert candidates[0]["safeZone9x16"]["width"] == 1080
    assert candidates[0]["safeZone9x16"]["needsManualCheck"] is False
    assert candidates[2]["safeZone9x16"]["needsManualCheck"] is True


def test_ten_minute_fixture_yields_phrase_edge_candidates() -> None:
    """A 10-minute transcript yields candidates on sentence edges.

    Each candidate starts at or just before a sentence start and
    ends at or just after a sentence end, never inside a word, and
    candidates stay non-overlapping inside the length window.
    """
    transcript = _ten_minute_transcript()
    assert (transcript["duration"]) >= 590.0  # type: ignore[operator]
    manifest = find_clips(transcript)  # type: ignore[arg-type]
    candidates = manifest["candidates"]
    assert candidates
    words = transcript["words"]  # type: ignore[attr-defined]
    for index, clip in enumerate(candidates):
        assert 25.0 <= clip["durationSeconds"] <= 50.0
        assert clip["text"]
        assert clip["sentences"]
        for word in words:
            assert not word["start"] < clip["startSeconds"] < word["end"]
            assert not word["start"] < clip["endSeconds"] < word["end"]
        if index > 0:
            assert clip["startSeconds"] >= candidates[index - 1]["endSeconds"]


def test_weak_transcript_yields_no_candidates_with_rejection_reasons() -> None:
    """Low alignment support is rejected with an explicit reason."""
    words, end = _make_words(
        "uh maybe something happens here and then we wait for it to finish eventually",
        1.0,
        step=1.8,
        gap=0.2,
        confidence=0.12,
    )
    # Pad the weak material past the minimum duration so the alignment
    # gate, not the length gate, is what rejects it.
    words2, end2 = _make_words(
        "still waiting here for something to happen at all today now. " * 3,
        end + 1.0,
        step=1.8,
        gap=0.2,
        confidence=0.12,
    )
    # The weak take carries no forced alignment on any word.
    for word in [*words, *words2]:
        word["aligned"] = False
    all_words = words + words2
    transcript = {
        "source": "weak-take.mov",
        "duration": end2 + 1.0,
        "segments": [
            {
                "start": all_words[0]["start"],
                "end": all_words[-1]["end"],
                "text": " ".join(str(word["text"]) for word in all_words),
                "words": all_words,
            }
        ],
        "words": all_words,
    }
    manifest = find_clips(transcript)
    assert manifest["candidates"] == []
    assert manifest["rejected"]
    assert any(
        "alignment" in item["reason"] or "too short" in item["reason"]
        for item in manifest["rejected"]
    )


def test_exact_max_duration_window_shrinks_padding_instead_of_exceeding() -> None:
    """A window padded past max duration shrinks back to exactly max."""
    tokens = ["Why"] + ["word"] * 98 + ["done."]
    words, _cursor = _make_words(" ".join(tokens), 1.0)
    words[-1]["end"] = 51.0
    transcript = {
        "source": "exact-50s.mov",
        "duration": 55.0,
        "segments": [
            {
                "start": words[0]["start"],
                "end": words[-1]["end"],
                "text": " ".join(tokens),
                "words": words,
            }
        ],
        "words": words,
    }
    manifest = find_clips(transcript)
    assert len(manifest["candidates"]) == 1
    clip = manifest["candidates"][0]
    assert clip["durationSeconds"] <= 50.0
    assert clip["durationSeconds"] == 50.0


def test_persian_sentence_end_and_hook_word_are_recognised() -> None:
    """Persian ؟ ends a sentence and چرا raises the hook score."""
    words, cursor = _make_words(
        "چرا این روند هر هفته تکرار میشود؟ " + "کلمه " * 60 + "تمام میشود.",
        1.0,
        step=0.45,
        gap=0.05,
    )
    transcript = {
        "source": "persian-talk.mov",
        "duration": cursor + 2.0,
        "segments": [
            {
                "start": words[0]["start"],
                "end": words[-1]["end"],
                "text": " ".join(str(word["text"]) for word in words),
                "words": words,
            }
        ],
        "words": words,
    }
    manifest = find_clips(transcript)
    assert manifest["candidates"]
    first = manifest["candidates"][0]
    assert first["hookScore"] == pytest.approx(0.95)
    assert first["sentences"][0]["text"].startswith("چرا")
    assert first["sentences"][0]["text"].endswith("میشود؟")


def test_missing_segments_is_a_value_error() -> None:
    """A transcript without segments refuses loudly, not silently."""
    with pytest.raises(ValueError, match="segments"):
        find_clips({"source": "empty.mov", "duration": 10.0, "segments": []})


def test_inverted_duration_window_is_a_value_error() -> None:
    """min_duration at or past max_duration refuses before any search."""
    with pytest.raises(ValueError, match="min_duration"):
        find_clips(
            _strong_transcript(),  # type: ignore[arg-type]
            settings=ClipFindSettings(min_duration=50.0, max_duration=25.0),
        )
