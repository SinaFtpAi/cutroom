"""Select non-overlapping short-form clip candidates from a transcript.

This module ports the candidate selection of Studio's ``shorts.py``
(task P14.10, feature F-146) to the Cutwright bridge shape: contiguous
sentence windows of an aligned transcript, scored on a five-part
rubric (hook, standalone sense, density, payoff, clarity), with cut
edges padded into the gaps around boundary words so an edge never
lands inside a word. Greedy selection by descending score keeps the
chosen candidates non-overlapping. Times stay in seconds here
because the align tool's words are the edge input; frame bounds are
derived from the requested frame rate for the timeline consumers.
"""

import re
from dataclasses import dataclass, field
from typing import Final

TOOL_VERSION: Final = "0.1.0"
"""Clip finder version stamped on every manifest it produces."""

DEFAULT_MIN_DURATION: Final = 25.0
"""Default shortest clip length in seconds."""

DEFAULT_MAX_DURATION: Final = 50.0
"""Default longest clip length in seconds."""

DEFAULT_TOP_N: Final = 3
"""Default maximum number of non-overlapping candidates to select."""

DEFAULT_MIN_SCORE: Final = 0.50
"""Default minimum rubric score (0 to 1) a candidate must reach."""

DEFAULT_EDGE_PAD: Final = 0.08
"""Default padding in seconds placed outside boundary words when safe."""

DEFAULT_FPS: Final = 30.0
"""Default frame rate used to derive frame bounds from seconds."""

_MIN_ALIGNMENT_SCORE: Final = 0.35
"""Lowest mean alignment support a window may carry into selection."""

# Vertical delivery canvas and the bands the platform UI keeps clear
# at 1080x1920 (carried over from Studio's shorts tool).
VERTICAL_WIDTH: Final = 1080
"""Width in pixels of the vertical delivery canvas."""

VERTICAL_HEIGHT: Final = 1920
"""Height in pixels of the vertical delivery canvas."""

VERTICAL_TOP_RESERVED: Final = 250
"""Top band in pixels the platform UI covers on the vertical canvas."""

VERTICAL_BOTTOM_RESERVED: Final = 420
"""Bottom band in pixels the platform UI covers on the vertical canvas."""

_COVERAGE_FOR_CROP: Final = 0.4
"""Share of a window face spans must cover before any crop is chosen."""

_TALKING_HEAD_SHARE: Final = 0.65
"""Talking-head share of a window that earns the face-track crop."""

_FULL_FRAME_SHARE: Final = 0.65
"""Screen or b-roll share of a window that earns the full-frame fit."""

_FULL_FRAME_TALKING_HEAD_MAX: Final = 0.15
"""Talking-head share below which screen or b-roll may fit full-frame."""

_STANDALONE_SWEET_SPOT_MIN: Final = 28.0
"""Lowest duration in seconds that earns the standalone-sense bonus."""

_STANDALONE_SWEET_SPOT_MAX: Final = 45.0
"""Highest duration in seconds that earns the standalone-sense bonus."""

_DENSE_WORDS_PER_SECOND_MIN: Final = 1.4
"""Speech pace in words per second that earns the full density score."""

_DENSE_WORDS_PER_SECOND_MAX: Final = 4.2
"""Speech pace in words per second above which density stops rising."""

_OK_WORDS_PER_SECOND_MIN: Final = 0.9
"""Speech pace in words per second that earns the partial density score."""

_PAYOFF_MIN_WORDS: Final = 4
"""Closing-sentence word count that earns the full payoff score."""

_HOOK_MIN_WORDS: Final = 4
"""Opening-sentence word count that earns the mid hook score."""

# Sentence-ending punctuation across Latin and Persian scripts.
SENTENCE_END_RE: Final = re.compile(r"[.!?؟\n]+$")
"""Pattern matching a word that ends a sentence."""

# Emphasis/question markers that signal hooks or emotional beats.
HOOK_SIGNAL_RE: Final = re.compile(
    r"[?؟!]|\b(why|how|never|stop|mistake|secret|truth|چرا|چطور|هرگز|اشتباه|راز)\b",
    re.IGNORECASE,
)
"""Pattern matching hook words and question or exclamation marks."""

NUMBER_SIGNAL_RE: Final = re.compile(r"\d+|[\u06F0-\u06F9]+")
"""Pattern matching a Latin or Persian digit run inside a window."""


@dataclass(frozen=True)
class Word:
    """One aligned or transcribed word with time bounds.

    Attributes:
        text: The word text as transcribed.
        start: Word start in seconds.
        end: Word end in seconds; never before ``start``.
        score: Alignment confidence, or None when the tool gave none.
        aligned: Whether the word carries a forced alignment.
    """

    text: str
    start: float
    end: float
    score: float | None = None
    aligned: bool = True


@dataclass(frozen=True)
class SentenceUnit:
    """One contiguous sentence-level group of words.

    Attributes:
        text: The sentences words joined with single spaces.
        start: First word start in seconds.
        end: Last word end in seconds.
        words: The words of the sentence in transcript order.
        segment_indices: Transcript segment indexes the words came from.
        mean_alignment_score: Mean alignment score of the scored words.
    """

    text: str
    start: float
    end: float
    words: tuple[Word, ...]
    segment_indices: tuple[int, ...]
    mean_alignment_score: float


@dataclass(frozen=True)
class FaceSpan:
    """One classified visual span from a face-track or shot JSON.

    Attributes:
        start: Span start in seconds.
        end: Span end in seconds.
        shot_type: One of talking_head, screen, broll or uncertain.
        confidence: Classifier confidence from 0 to 1.
    """

    start: float
    end: float
    shot_type: str
    confidence: float = 1.0


@dataclass(frozen=True)
class WindowScore:
    """The rubric score of one sentence window and its hook component.

    Attributes:
        total: The weighted rubric score from 0.0 to 1.0.
        hook_score: The opening sentence hook component from 0.0 to 1.0.
        reason: The readable breakdown of every rubric part.
    """

    total: float
    hook_score: float
    reason: str


@dataclass(frozen=True)
class ClipFindSettings:
    """Tuning for one clip search: the length window and acceptance bar.

    Attributes:
        min_duration: Minimum clip length in seconds.
        max_duration: Maximum clip length in seconds.
        top_n: Maximum number of non-overlapping candidates.
        min_score: Minimum rubric score (0 to 1) for acceptance.
        pad: Padding in seconds offered outside boundary words.
        fps: Frame rate used to derive candidate frame bounds.
    """

    min_duration: float = DEFAULT_MIN_DURATION
    max_duration: float = DEFAULT_MAX_DURATION
    top_n: int = DEFAULT_TOP_N
    min_score: float = DEFAULT_MIN_SCORE
    pad: float = DEFAULT_EDGE_PAD
    fps: float = DEFAULT_FPS


@dataclass(frozen=True)
class _EligibleClip:
    """One scored candidate window before overlap selection.

    Attributes:
        score: The weighted rubric score.
        start: The word-safe cut start in seconds.
        end: The word-safe cut end in seconds.
        reason: The readable rubric breakdown.
        segment_indices: Transcript segments the window covers.
        text: The spoken text of the window.
        sentences: The sentence units the window covers.
        crop: The selected crop mode.
        hook_score: The hook component of the score.
        hook_start: Where the opening sentence starts.
        hook_end: Where the opening sentence ends.
    """

    score: float
    start: float
    end: float
    reason: str
    segment_indices: list[int]
    text: str
    sentences: list[SentenceUnit]
    crop: str
    hook_score: float
    hook_start: float
    hook_end: float


@dataclass(frozen=True)
class _SearchInputs:
    """Everything one window search reads, bundled so helpers stay small.

    Attributes:
        sentences: Sentence units in transcript order.
        all_words: Every transcript word, for the edge safety checks.
        duration: Total transcript duration in seconds.
        face_spans: Classified visual spans, possibly empty.
        settings: The search tuning in force.
    """

    sentences: tuple[SentenceUnit, ...]
    all_words: tuple[Word, ...]
    duration: float
    face_spans: tuple[FaceSpan, ...]
    settings: ClipFindSettings


def _required_float(row: dict[str, object], key: str, where: str) -> float:
    """Read one required numeric field from a transcript row.

    Args:
        row: The transcript word or segment row.
        key: The field name to read.
        where: Human-readable row name for the refusal message.

    Returns:
        The field value as a float.

    Raises:
        TypeError: When the field is missing or not a number, so a
            malformed transcript refuses with its location named.
    """
    value = row.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        message = f"transcript {where} has no numeric '{key}' field"
        raise TypeError(message)
    return float(value)


def _word_from_row(raw_word: object) -> Word | None:
    """Build one aligned word from its transcript row, or None to skip it.

    Rows that are not objects or carry no text are skipped so one bad
    row cannot refuse a whole transcript; a row with text but missing
    numeric times refuses through :func:`_required_float`, because
    guessed times would put cut edges inside words.

    Args:
        raw_word: One entry of a segment's ``words`` list.

    Returns:
        The word, or None when the row holds nothing usable.

    Raises:
        TypeError: When a text-bearing row lacks numeric times.
    """
    if not isinstance(raw_word, dict):
        return None
    word_text = str(raw_word.get("text", "")).strip()
    if not word_text:
        return None
    start = _required_float(raw_word, "start", "word")
    # Clamp an inverted span to a zero-length word at its start: the
    # timing is unusable, but dropping the word would silently move
    # the sentence edges around it.
    end = max(_required_float(raw_word, "end", "word"), start)
    # The Cutwright align tool stamps each word's score as ``confidence``
    # (see align's ``cutwright_node._word_document``), so that key wins;
    # the Studio ``score`` key stays as a fallback for older transcripts.
    # Reading only ``score`` would leave every real aligned word unscored,
    # default the sentence mean to 1.0, and silence the alignment gate.
    raw_score = raw_word.get("confidence")
    if not isinstance(raw_score, (int, float)) or isinstance(raw_score, bool):
        raw_score = raw_word.get("score")
    score = (
        float(raw_score)
        if isinstance(raw_score, (int, float)) and not isinstance(raw_score, bool)
        else None
    )
    aligned = bool(raw_word.get("aligned", True))
    return Word(text=word_text, start=start, end=end, score=score, aligned=aligned)


def _segment_span_word(segment: dict[str, object]) -> Word | None:
    """Build the one fallback word for a segment without word timings.

    Args:
        segment: The transcript segment row.

    Returns:
        A word spanning the whole segment text, or None when the
        segment carries no text.

    Raises:
        TypeError: When a text-bearing segment lacks a numeric span.
    """
    segment_text = str(segment.get("text", "")).strip()
    if not segment_text:
        return None
    start = _required_float(segment, "start", "segment")
    end = max(_required_float(segment, "end", "segment"), start)
    return Word(text=segment_text, start=start, end=end)


@dataclass
class _SentenceAccumulator:
    """Words and sentences gathered while scanning transcript segments.

    Attributes:
        all_words: Every accepted word in scan order.
        sentences: Closed sentence units in transcript order.
        current_words: Words of the sentence still open.
        current_seg_indices: Segment indexes the open sentence spans.
    """

    all_words: list[Word] = field(default_factory=list)
    sentences: list[SentenceUnit] = field(default_factory=list)
    current_words: list[Word] = field(default_factory=list)
    current_seg_indices: list[int] = field(default_factory=list)

    def append(self, word: Word, seg_idx: int) -> None:
        """Add one word to the flat list and the open sentence.

        Args:
            word: The accepted word.
            seg_idx: Index of the transcript segment it came from.
        """
        self.all_words.append(word)
        self.current_words.append(word)
        self.current_seg_indices.append(seg_idx)

    def flush(self) -> None:
        """Close the open sentence, if it holds words."""
        if not self.current_words:
            return
        text = " ".join(word.text for word in self.current_words).strip()
        scores = [word.score for word in self.current_words if word.score is not None]
        mean_score = sum(scores) / len(scores) if scores else 1.0
        self.sentences.append(
            SentenceUnit(
                text=text,
                start=self.current_words[0].start,
                end=self.current_words[-1].end,
                words=tuple(self.current_words),
                segment_indices=tuple(sorted(set(self.current_seg_indices))),
                mean_alignment_score=mean_score,
            )
        )
        self.current_words.clear()
        self.current_seg_indices.clear()


def _segment_word_rows(segment: dict[str, object]) -> list[object] | None:
    """Return a segment's word rows, or None when it has none usable.

    Args:
        segment: The transcript segment row.

    Returns:
        The word rows in file order, or None when the segment
        carries no word list to read timings from.
    """
    seg_words = segment.get("words")
    if not isinstance(seg_words, list) or not seg_words:
        return None
    return seg_words


def _parse_transcript(
    data: dict[str, object],
) -> tuple[str, float, list[Word], list[SentenceUnit]]:
    """Parse transcribe/align JSON into flat words and sentence units.

    Sentences close on sentence-ending punctuation (Latin or
    Persian) and at segment ends, so a window always starts and ends
    on a phrase edge instead of mid-sentence.

    Args:
        data: The parsed transcript JSON object.

    Returns:
        The source name, total duration in seconds, the flat sorted
        words, and the sentence units in transcript order.

    Raises:
        ValueError: When the transcript has no usable segments.
        TypeError: When a word or segment row lacks numeric times.
    """
    source = str(data.get("source", "unknown"))
    segments = data.get("segments")
    if not isinstance(segments, list) or not segments:
        message = "transcript JSON must contain a non-empty 'segments' list"
        raise ValueError(message)

    accumulator = _SentenceAccumulator()
    for seg_idx, segment in enumerate(segments):
        if not isinstance(segment, dict):
            continue
        word_rows = _segment_word_rows(segment)
        if word_rows is None:
            # Fall back to the segment-level span when word timings are
            # absent, so a segment-only transcript still yields windows.
            span_word = _segment_span_word(segment)
            if span_word is not None:
                accumulator.append(span_word, seg_idx)
                accumulator.flush()
            continue

        for raw_word in word_rows:
            word = _word_from_row(raw_word)
            if word is None:
                continue
            accumulator.append(word, seg_idx)
            if SENTENCE_END_RE.search(word.text):
                accumulator.flush()

        # A segment break also closes a sentence: alignment segments
        # already respect phrase edges, and carrying a partial
        # sentence across one would start a clip mid-thought. Flushing
        # an empty open sentence is a no-op.
        accumulator.flush()

    accumulator.all_words.sort(key=lambda item: (item.start, item.end))
    return (
        source,
        _duration_seconds(data, accumulator.all_words),
        accumulator.all_words,
        accumulator.sentences,
    )


def _duration_seconds(data: dict[str, object], all_words: list[Word]) -> float:
    """Read the transcript duration, falling back to the last word end.

    Args:
        data: The parsed transcript JSON object.
        all_words: The flat sorted words parsed from it.

    Returns:
        The declared duration in seconds when numeric, else the
        last word end, else 0.0 for a wordless transcript.
    """
    raw_duration = data.get("duration")
    if isinstance(raw_duration, (int, float)) and not isinstance(raw_duration, bool):
        return float(raw_duration)
    return all_words[-1].end if all_words else 0.0


def _parse_face_track(data: dict[str, object] | None) -> list[FaceSpan]:
    """Parse optional face-track or shot-classification JSON into spans.

    Args:
        data: The parsed face-track JSON object, or None.

    Returns:
        The visual spans in file order; empty without a face track.
    """
    if data is None:
        return []
    raw_spans = data.get("tracks") or data.get("spans") or data.get("segments") or []
    spans: list[FaceSpan] = []
    if not isinstance(raw_spans, list):
        return spans
    for item in raw_spans:
        if not isinstance(item, dict):
            continue
        confidence_raw = item.get("confidence", 1.0)
        confidence = (
            float(confidence_raw)
            if isinstance(confidence_raw, (int, float)) and not isinstance(confidence_raw, bool)
            else 1.0
        )
        spans.append(
            FaceSpan(
                start=_required_float(item, "start", "face span"),
                end=_required_float(item, "end", "face span"),
                shot_type=str(item.get("type") or item.get("shot_type") or "uncertain"),
                confidence=confidence,
            )
        )
    return spans


def _safe_cut_edges(
    raw_start: float,
    raw_end: float,
    all_words: tuple[Word, ...],
    duration: float,
    pad: float,
) -> tuple[float, float] | None:
    """Compute padded cut edges guaranteed not to land inside a word.

    Padding reaches into the silence around the boundary words; when
    a word touches the raw edge the boundary moves to the midpoint
    of the gap beside it, so the kept audio never starts or ends
    mid-word.

    Args:
        raw_start: First kept word start in seconds.
        raw_end: Last kept word end in seconds.
        all_words: Every transcript word, for the straddle check.
        duration: Total transcript duration in seconds.
        pad: Padding in seconds offered outside the raw edges.

    Returns:
        The (start, end) cut edges in seconds, or None when no
        word-safe edges exist for the window.
    """
    start = max(0.0, raw_start - pad)
    end = min(duration, raw_end + pad)

    for word in all_words:
        if word.end <= raw_start and word.end > start:
            start = (word.end + raw_start) / 2.0
        if word.start < start < word.end:
            start = word.end

    for word in all_words:
        if word.start >= raw_end and word.start < end:
            end = (raw_end + word.start) / 2.0
        if word.start < end < word.end:
            end = word.start

    start = round(start, 3)
    end = round(end, 3)

    # Final safety verification: no word may strictly straddle an edge.
    for word in all_words:
        if word.start < start < word.end or word.start < end < word.end:
            return None
    if end <= start:
        return None
    return start, end


def _select_crop(start: float, end: float, face_spans: tuple[FaceSpan, ...]) -> str:
    """Choose the crop mode for a window from face-track spans.

    Args:
        start: Window start in seconds.
        end: Window end in seconds.
        face_spans: Classified visual spans, possibly empty.

    Returns:
        ``face-track 9:16`` for a talking head,
        ``full-frame fit`` for screen or b-roll without a face, or
        ``editor-override-needed`` when neither dominates.
    """
    if not face_spans:
        return "editor-override-needed"

    totals: dict[str, float] = {"talking_head": 0.0, "screen": 0.0, "broll": 0.0, "uncertain": 0.0}
    covered = 0.0
    for span in face_spans:
        overlap = max(0.0, min(end, span.end) - max(start, span.start))
        if overlap <= 0.0:
            continue
        covered += overlap
        key = span.shot_type if span.shot_type in totals else "uncertain"
        totals[key] += overlap * span.confidence

    window_len = max(end - start, 1e-6)
    if covered < window_len * _COVERAGE_FOR_CROP:
        return "editor-override-needed"
    if totals["talking_head"] >= window_len * _TALKING_HEAD_SHARE:
        return "face-track 9:16"
    screen_or_broll = totals["screen"] + totals["broll"]
    if (
        screen_or_broll >= window_len * _FULL_FRAME_SHARE
        and totals["talking_head"] < window_len * _FULL_FRAME_TALKING_HEAD_MAX
    ):
        return "full-frame fit"
    return "editor-override-needed"


def _score_window(group: tuple[SentenceUnit, ...], duration: float) -> WindowScore:
    """Score one sentence group on the five-part short-form rubric.

    Args:
        group: The contiguous sentences of the window.
        duration: The padded window duration in seconds.

    Returns:
        The weighted total, the hook component, and the readable
        rubric breakdown carried into the candidate reason.
    """
    joined_text = " ".join(unit.text for unit in group)
    words = [word for unit in group for word in unit.words]
    word_count = len(words)
    if word_count == 0 or duration <= 0:
        return WindowScore(total=0.0, hook_score=0.0, reason="empty speech")

    # 1. Hook strength: a question, contrast or concrete claim opening.
    hook_score = 0.55
    if HOOK_SIGNAL_RE.search(group[0].text):
        hook_score = 0.95
    elif len(group[0].words) >= _HOOK_MIN_WORDS:
        hook_score = 0.75

    # 2. Standalone sense: several complete sentences in the sweet spot.
    standalone_score = min(1.0, 0.35 + 0.15 * min(len(group), 4))
    if _STANDALONE_SWEET_SPOT_MIN <= duration <= _STANDALONE_SWEET_SPOT_MAX:
        standalone_score = min(1.0, standalone_score + 0.15)

    # 3. Value density: natural speech pace, boosted by concrete numbers.
    words_per_second = word_count / duration
    if _DENSE_WORDS_PER_SECOND_MIN <= words_per_second <= _DENSE_WORDS_PER_SECOND_MAX:
        density_score = 0.85
    elif words_per_second >= _OK_WORDS_PER_SECOND_MIN:
        density_score = 0.60
    else:
        density_score = 0.3
    if NUMBER_SIGNAL_RE.search(joined_text):
        density_score = min(1.0, density_score + 0.15)

    # 4. Payoff: the closing sentence is complete and substantial.
    payoff_score = 0.85 if len(group[-1].words) >= _PAYOFF_MIN_WORDS else 0.45

    # 5. Alignment and clarity confidence of the kept words.
    aligned_ratio = sum(1 for word in words if word.aligned) / word_count
    mean_align = sum(unit.mean_alignment_score for unit in group) / len(group)
    clarity_score = max(0.0, min(1.0, 0.5 * aligned_ratio + 0.5 * mean_align))

    total = (
        0.25 * hook_score
        + 0.25 * standalone_score
        + 0.20 * density_score
        + 0.15 * payoff_score
        + 0.15 * clarity_score
    )
    reason = (
        f"hook={hook_score:.2f}, standalone={standalone_score:.2f}, "
        f"density={density_score:.2f}, payoff={payoff_score:.2f}, clarity={clarity_score:.2f}"
    )
    return WindowScore(total=round(total, 3), hook_score=round(hook_score, 3), reason=reason)


def _safe_zone_metadata(crop: str) -> dict[str, object]:
    """Describe the vertical safe zone a candidate needs before it is cut.

    Args:
        crop: The selected crop mode for the candidate.

    Returns:
        The vertical canvas, the reserved bands and whether an
        editor must confirm the crop first.
    """
    return {
        "width": VERTICAL_WIDTH,
        "height": VERTICAL_HEIGHT,
        "crop": crop,
        "topReserved": VERTICAL_TOP_RESERVED,
        "bottomReserved": VERTICAL_BOTTOM_RESERVED,
        "needsManualCheck": crop == "editor-override-needed",
    }


def _candidate_record(
    clip_id: str,
    clip: _EligibleClip,
    fps: float,
) -> dict[str, object]:
    """Build the JSON record for one selected candidate.

    Args:
        clip_id: The assigned candidate id, such as ``short-01``.
        clip: The eligible window that won selection.
        fps: Frame rate for the derived frame bounds.

    Returns:
        The candidate record with seconds and frame bounds, score,
        hook window, crop, safe zone, text and sentence spans.
    """
    return {
        "id": clip_id,
        "startSeconds": clip.start,
        "endSeconds": clip.end,
        "durationSeconds": round(clip.end - clip.start, 3),
        "startFrame": round(clip.start * fps),
        "endFrame": round(clip.end * fps),
        "score": clip.score,
        "hookScore": clip.hook_score,
        "hookWindow": {
            "startSeconds": round(clip.hook_start, 3),
            "endSeconds": round(clip.hook_end, 3),
        },
        "safeZone9x16": _safe_zone_metadata(clip.crop),
        "reason": clip.reason,
        "selectedCrop": clip.crop,
        "result": "selected",
        "text": clip.text,
        "segmentIndices": clip.segment_indices,
        "sentences": [
            {
                "startSeconds": round(unit.start, 3),
                "endSeconds": round(unit.end, 3),
                "text": unit.text,
            }
            for unit in clip.sentences
        ],
    }


def _validate_settings(settings: ClipFindSettings) -> None:
    """Refuse a search tuning whose window can never accept a clip.

    Args:
        settings: The tuning to check.

    Raises:
        ValueError: When the duration window is inverted or the
            frame rate is not positive.
    """
    if (
        settings.min_duration <= 0
        or settings.max_duration <= 0
        or settings.min_duration >= settings.max_duration
    ):
        message = (
            f"min_duration ({settings.min_duration}s) must be positive and below "
            f"max_duration ({settings.max_duration}s)"
        )
        raise ValueError(message)
    if settings.fps <= 0:
        message = f"fps ({settings.fps}) must be positive"
        raise ValueError(message)


def _rejected_record(
    start_seconds: float,
    end_seconds: float,
    duration_seconds: float,
    score: float,
    reason: str,
) -> dict[str, object]:
    """Build one rejection record naming why a window was not selected.

    Args:
        start_seconds: Window start in seconds.
        end_seconds: Window end in seconds.
        duration_seconds: Window length in seconds.
        score: The window score, or 0.0 when it was never scored.
        reason: The readable refusal reason.

    Returns:
        The rejection record for the manifest.
    """
    return {
        "startSeconds": round(start_seconds, 3),
        "endSeconds": round(end_seconds, 3),
        "durationSeconds": round(duration_seconds, 3),
        "score": score,
        "reason": reason,
    }


def _shrink_to_max_duration(
    cut_start: float,
    cut_end: float,
    raw_start: float,
    raw_end: float,
    max_duration: float,
) -> tuple[float, float]:
    """Shrink optional edge padding back until the window fits the max.

    Padding is what pushed the window over the limit, so it is the
    first thing given back; the raw word edges are never crossed
    inward by more than a millisecond rounding step.

    Args:
        cut_start: Padded cut start in seconds.
        cut_end: Padded cut end in seconds.
        raw_start: First kept word start in seconds.
        raw_end: Last kept word end in seconds.
        max_duration: Longest accepted clip length in seconds.

    Returns:
        The (start, end) cut edges, at most ``max_duration`` long
        whenever the available padding covers the excess.
    """
    if round(cut_end - cut_start, 3) <= max_duration:
        return cut_start, cut_end
    excess = cut_end - cut_start - max_duration
    left_pad = max(0.0, raw_start - cut_start)
    right_pad = max(0.0, cut_end - raw_end)
    take_left = min(left_pad, excess / 2.0)
    take_right = min(right_pad, excess - take_left)
    if take_left + take_right < excess:
        take_left = min(left_pad, excess - take_right)
    cut_start = round(cut_start + take_left, 3)
    cut_end = round(cut_end - take_right, 3)
    if round(cut_end - cut_start, 3) > max_duration:
        if cut_end > raw_end:
            cut_end = round(cut_end - 0.001, 3)
        elif cut_start < raw_start:
            cut_start = round(cut_start + 0.001, 3)
    return cut_start, cut_end


def _classify_window(
    inputs: _SearchInputs,
    group: tuple[SentenceUnit, ...],
    raw_start: float,
    raw_end: float,
) -> _EligibleClip | dict[str, object]:
    """Score one sentence window, or record why it cannot be a clip.

    Args:
        inputs: The search inputs and tuning in force.
        group: The contiguous sentences of the window.
        raw_start: First kept word start in seconds.
        raw_end: Last kept word end in seconds.

    Returns:
        The eligible clip when the window passes every gate, else
        its rejection record.
    """
    settings = inputs.settings
    edges = _safe_cut_edges(raw_start, raw_end, inputs.all_words, inputs.duration, settings.pad)
    if edges is None:
        return _rejected_record(
            raw_start, raw_end, raw_end - raw_start, 0.0, "cut edge would land inside a word"
        )
    cut_start, cut_end = edges
    cut_start, cut_end = _shrink_to_max_duration(
        cut_start, cut_end, raw_start, raw_end, settings.max_duration
    )
    cut_duration = round(cut_end - cut_start, 3)
    if cut_duration < settings.min_duration or cut_duration > settings.max_duration:
        return _rejected_record(
            cut_start,
            cut_end,
            cut_duration,
            0.0,
            f"padded duration out of bounds ({cut_duration:.2f}s "
            f"not in [{settings.min_duration:.2f}s, {settings.max_duration:.2f}s])",
        )

    window_score = _score_window(group, cut_duration)
    mean_align = sum(unit.mean_alignment_score for unit in group) / len(group)
    if mean_align < _MIN_ALIGNMENT_SCORE:
        return _rejected_record(
            cut_start,
            cut_end,
            cut_duration,
            window_score.total,
            f"low alignment support ({mean_align:.2f} < {_MIN_ALIGNMENT_SCORE:.2f})",
        )
    if window_score.total < settings.min_score:
        return _rejected_record(
            cut_start,
            cut_end,
            cut_duration,
            window_score.total,
            f"score below threshold ({window_score.total:.3f} < {settings.min_score:.3f})",
        )

    seg_indices = sorted({idx for unit in group for idx in unit.segment_indices})
    return _EligibleClip(
        score=window_score.total,
        start=cut_start,
        end=cut_end,
        reason=window_score.reason,
        segment_indices=seg_indices,
        text=" ".join(unit.text for unit in group),
        sentences=list(group),
        crop=_select_crop(cut_start, cut_end, inputs.face_spans),
        hook_score=window_score.hook_score,
        hook_start=group[0].start,
        hook_end=group[0].end,
    )


def _windows_for_start(
    inputs: _SearchInputs,
    start_idx: int,
) -> tuple[list[_EligibleClip], list[dict[str, object]]]:
    """Enumerate every in-window sentence group starting at one index.

    Args:
        inputs: The search inputs and tuning in force.
        start_idx: Index of the first sentence of each group.

    Returns:
        The eligible clips and rejection records for this start.
    """
    settings = inputs.settings
    eligible: list[_EligibleClip] = []
    rejected: list[dict[str, object]] = []
    # Each group starts and ends on a sentence edge by construction;
    # the padded cut edges are then clamped so they never straddle a
    # word inside _classify_window.
    for end_idx in range(start_idx, len(inputs.sentences)):
        group = inputs.sentences[start_idx : end_idx + 1]
        raw_start = group[0].start
        raw_end = group[-1].end
        span_duration = raw_end - raw_start
        if span_duration < settings.min_duration:
            continue
        if span_duration > settings.max_duration:
            if start_idx == end_idx:
                rejected.append(
                    _rejected_record(
                        raw_start,
                        raw_end,
                        span_duration,
                        0.0,
                        f"single sentence too long ({span_duration:.2f}s "
                        f"> {settings.max_duration:.2f}s)",
                    )
                )
            break
        outcome = _classify_window(inputs, group, raw_start, raw_end)
        if isinstance(outcome, _EligibleClip):
            eligible.append(outcome)
        else:
            rejected.append(outcome)
    return eligible, rejected


def _select_candidates(
    eligible: list[_EligibleClip],
    top_n: int,
) -> tuple[list[tuple[str, _EligibleClip]], list[dict[str, object]]]:
    """Greedily keep the highest-scoring non-overlapping windows.

    Args:
        eligible: Every window that passed the acceptance gates.
        top_n: Maximum number of candidates to keep.

    Returns:
        The selected (id, clip) pairs in selection order and the
        rejection records for the windows that lost.
    """
    ordered = sorted(eligible, key=lambda item: (-item.score, item.start))
    selected: list[tuple[str, _EligibleClip]] = []
    rejected: list[dict[str, object]] = []
    for clip in ordered:
        overlapping = next(
            (
                (selected_id, item)
                for selected_id, item in selected
                if not (clip.end <= item.start or clip.start >= item.end)
            ),
            None,
        )
        if overlapping is not None:
            rejected.append(
                _rejected_record(
                    clip.start,
                    clip.end,
                    clip.end - clip.start,
                    clip.score,
                    f"overlaps higher-scoring candidate {overlapping[0]}",
                )
            )
            continue
        if len(selected) >= top_n:
            rejected.append(
                _rejected_record(
                    clip.start,
                    clip.end,
                    clip.end - clip.start,
                    clip.score,
                    f"exceeds top-{top_n} limit",
                )
            )
            continue
        selected.append((f"short-{len(selected) + 1:02d}", clip))
    return selected, rejected


def find_clips(
    transcript: dict[str, object],
    face_track: dict[str, object] | None = None,
    settings: ClipFindSettings | None = None,
) -> dict[str, object]:
    """Generate non-overlapping clip candidates from a transcript.

    Contiguous sentence windows inside the length window are scored
    and greedily selected by descending score, so no two candidates
    overlap and every candidate starts and ends on a phrase edge.

    Args:
        transcript: Parsed transcribe/align JSON object.
        face_track: Optional parsed face-track/shot JSON object.
        settings: Search tuning; defaults apply when omitted.

    Returns:
        Manifest dictionary with ``tool``, ``toolVersion``, ``source``,
        ``durationSeconds``, ``candidates`` and ``rejected`` (each
        rejection naming its reason).

    Raises:
        ValueError: When the duration window is inverted or the
            transcript has no usable segments.
        TypeError: When a transcript row lacks numeric times.
    """
    resolved = ClipFindSettings() if settings is None else settings
    _validate_settings(resolved)

    source, duration, all_words, sentences = _parse_transcript(transcript)
    inputs = _SearchInputs(
        sentences=tuple(sentences),
        all_words=tuple(all_words),
        duration=duration,
        face_spans=tuple(_parse_face_track(face_track)),
        settings=resolved,
    )

    eligible: list[_EligibleClip] = []
    rejected: list[dict[str, object]] = []
    for start_idx in range(len(sentences)):
        window_eligible, window_rejected = _windows_for_start(inputs, start_idx)
        eligible.extend(window_eligible)
        rejected.extend(window_rejected)

    selected, selection_rejected = _select_candidates(eligible, resolved.top_n)
    rejected.extend(selection_rejected)

    selected.sort(key=lambda pair: pair[1].start)
    candidates = [_candidate_record(clip_id, clip, resolved.fps) for clip_id, clip in selected]
    if not candidates and sentences:
        # Name the length gate when nothing at all could be kept, so
        # a too-short transcript explains itself instead of looking
        # like an empty success.
        total_span = sentences[-1].end - sentences[0].start
        if total_span < resolved.min_duration:
            rejected.append(
                _rejected_record(
                    sentences[0].start,
                    sentences[-1].end,
                    total_span,
                    0.0,
                    f"too short ({total_span:.2f}s < {resolved.min_duration:.2f}s)",
                )
            )

    return {
        "tool": "clips",
        "toolVersion": TOOL_VERSION,
        "source": source,
        "durationSeconds": round(duration, 3),
        "candidates": candidates,
        "rejected": rejected,
    }
