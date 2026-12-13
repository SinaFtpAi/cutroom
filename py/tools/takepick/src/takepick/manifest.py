"""Build the manifest, the one data set shared by page, renderer and checks.

Every time is rounded to 3 decimals. A clip name is built from the rounded times in centiseconds,
so a name changes exactly when its clip changes, and a stale clip can never keep an old name.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from takepick.config import ENCODING, Line, Take, TakepickError, TakesConfig

# The JSON types of the manifest. The type statement allows the recursion.
type JsonValue = (
    str | int | float | bool | list[JsonValue] | dict[str, JsonValue] | None
)
type JsonObject = dict[str, JsonValue]

SECONDS_DECIMALS: Final[int] = 3
CENTISECONDS_PER_SECOND: Final[int] = 100
CENTISECOND_DIGITS: Final[int] = 6
TAKE_NUMBER_DIGITS: Final[int] = 2
JSON_INDENT: Final[int] = 2
VIDEO_SUFFIX: Final[str] = ".mp4"
POSTER_SUFFIX: Final[str] = ".jpg"
CLIPS_URL_PREFIX: Final[str] = "/clips/"
# Shared with the server, which refuses any clip name that does not match exactly.
CLIP_NAME_PATTERN: Final[re.Pattern[str]] = re.compile(
    r"[0-9A-Za-z]+-(?:[0-9]{2}|whole)-[0-9]{6}-[0-9]{6}\.(?:mp4|jpg)"
)


class Seconds:
    """The rounding and the centisecond form of every time in the manifest."""

    @staticmethod
    def rounded(value: float) -> float:
        """Round a time in seconds to 3 decimals.

        Args:
            value: The time in seconds.

        Returns:
            The rounded time.
        """
        return round(value, SECONDS_DECIMALS)

    @staticmethod
    def centiseconds(value: float) -> str:
        """Return a time as a zero padded count of centiseconds, for a clip name.

        Args:
            value: A time already rounded to 3 decimals.

        Returns:
            Six digits, such as ``001190`` for 11.9 seconds.
        """
        return str(round(value * CENTISECONDS_PER_SECOND)).zfill(CENTISECOND_DIGITS)


class ClipNames:
    """The file names of the preview clips and their posters."""

    @staticmethod
    def take(line_id: str, number: int, start: float, end: float) -> str:
        """Return the name of the clip of one take.

        Args:
            line_id: The line id.
            number: The 1 based take number.
            start: The clip start in seconds, already clamped and rounded.
            end: The clip end in seconds, already clamped and rounded.

        Returns:
            The file name, such as ``1-01-001190-001620.mp4``.
        """
        take_number = str(number).zfill(TAKE_NUMBER_DIGITS)
        return (
            f"{line_id}-{take_number}-{Seconds.centiseconds(start)}"
            f"-{Seconds.centiseconds(end)}{VIDEO_SUFFIX}"
        )

    @staticmethod
    def whole(line_id: str, start: float, end: float) -> str:
        """Return the name of the whole-line clip.

        Args:
            line_id: The line id.
            start: The region start in seconds, already clamped and rounded.
            end: The region end in seconds, already clamped and rounded.

        Returns:
            The file name, such as ``1-whole-001030-002600.mp4``.
        """
        return (
            f"{line_id}-whole-{Seconds.centiseconds(start)}"
            f"-{Seconds.centiseconds(end)}{VIDEO_SUFFIX}"
        )

    @staticmethod
    def poster(clip_name: str) -> str:
        """Return the name of the poster image of a clip.

        Args:
            clip_name: The name of the clip file.

        Returns:
            The same name with the poster suffix.
        """
        return Path(clip_name).with_suffix(POSTER_SUFFIX).name


@dataclass(frozen=True)
class TimedWord:
    """One transcript word with its times in seconds.

    Attributes:
        text: The word, without surrounding spaces.
        start: Where the word starts.
        end: Where the word ends.
    """

    text: str
    start: float
    end: float


class TranscriptWords:
    """The timed words of a transcript, in spoken order.

    Args:
        words: The words, empty ones already removed.
    """

    def __init__(self, words: tuple[TimedWord, ...]) -> None:
        """Keep the words.

        Args:
            words: The words in spoken order.
        """
        self._words = words

    @classmethod
    def from_file(cls, path: Path) -> TranscriptWords:
        """Read a transcribe or align JSON file.

        The words of all segments are used, in order. When no segment has a ``words`` list,
        the top level ``words`` list is used.

        Args:
            path: The transcript JSON file.

        Returns:
            The words of the transcript.

        Raises:
            TakepickError: If the file cannot be read or does not have the expected shape.
        """
        raw = cls._read(path)
        segments = raw.get("segments")
        entries: list[object] = []
        if isinstance(segments, list) and any(
            isinstance(segment, dict) and "words" in segment for segment in segments
        ):
            for segment in segments:
                if isinstance(segment, dict):
                    entries.extend(cls._word_list(segment.get("words", []), path))
        else:
            entries = cls._word_list(raw.get("words", []), path)
        words = tuple(cls._word(entry, path) for entry in entries)
        # Flagged zero-length unplaced aligner words carry no usable
        # time: _word keeps them only so this filter can drop them
        # before timed scoring ever sees them.
        return cls(
            tuple(
                word
                for word in words
                if word.text and word.end > word.start
            )
        )

    def within(self, start: float, end: float) -> tuple[TimedWord, ...]:
        """Return the words whose midpoint lies in a time range.

        Args:
            start: The range start in seconds.
            end: The range end in seconds.

        Returns:
            The words in spoken order.
        """
        return tuple(
            word
            for word in self._words
            if start <= (word.start + word.end) / 2 <= end
        )

    def excerpt(self, start: float, end: float) -> str:
        """Return the words whose midpoint lies in a time range.

        Args:
            start: The range start in seconds.
            end: The range end in seconds.

        Returns:
            The words in order, joined by one space.
        """
        return " ".join(word.text for word in self.within(start, end))

    @staticmethod
    def _read(path: Path) -> dict[str, object]:
        """Read the transcript file as a JSON object.

        Args:
            path: The transcript file.

        Returns:
            The decoded object.

        Raises:
            TakepickError: If the file cannot be read or is not a JSON object.
        """
        try:
            raw: object = json.loads(path.read_text(encoding=ENCODING))
        except OSError as error:
            raise TakepickError(
                f"cannot read transcript {path}: {error.strerror}"
            ) from error
        except json.JSONDecodeError as error:
            raise TakepickError(
                f"transcript {path} is not valid JSON: {error}"
            ) from error
        if not isinstance(raw, dict):
            raise TakepickError(f"transcript {path} must hold a JSON object")
        return raw

    @staticmethod
    def _word_list(value: object, path: Path) -> list[object]:
        """Return a ``words`` value that must be a list.

        Args:
            value: The decoded ``words`` value.
            path: The transcript file, for the error message.

        Returns:
            The list of word entries.

        Raises:
            TakepickError: If the value is not a list.
        """
        if not isinstance(value, list):
            raise TakepickError(f"transcript {path}: a words value must be a list")
        return list(value)

    @classmethod
    def _word(cls, entry: object, path: Path) -> TimedWord:
        """Read one word entry with its text and times.

        Args:
            entry: The decoded word.
            path: The transcript file, for the error message.

        Returns:
            The word, with its text stripped.

        Raises:
            TakepickError: If the entry has no text or its times are not numbers.
        """
        if not isinstance(entry, dict):
            raise TakepickError(f"transcript {path}: every word needs a text field")
        text = entry.get("text")
        if not isinstance(text, str):
            raise TakepickError(f"transcript {path}: every word needs a text field")
        start = cls._seconds(entry.get("start"), path)
        end = cls._seconds(entry.get("end"), path)
        flagged_unplaced = entry.get("zero_length") is True or entry.get("aligned") is False
        if not (math.isfinite(start) and math.isfinite(end)) or start < 0 or end < 0:
            raise TakepickError(f"transcript {path}: a word time is impossible")
        if end <= start and not flagged_unplaced:
            raise TakepickError(
                f"transcript {path}: a word end must be after its start"
            )
        return TimedWord(text=text.strip(), start=start, end=end)

    @staticmethod
    def _seconds(value: object, path: Path) -> float:
        """Return a word time as a float.

        Args:
            value: The decoded start or end value.
            path: The transcript file, for the error message.

        Returns:
            The time in seconds.

        Raises:
            TakepickError: If the value is not a number.
        """
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise TakepickError(f"transcript {path}: a word time is not a number")
        return float(value)


@dataclass(frozen=True)
class ManifestTake:
    """One take as the page and the clip renderer see it.

    Attributes:
        number: The 1 based take number within its line.
        start: Camera seconds where the take starts.
        end: Camera seconds where the take ends.
        pick: Whether this is Claude's suggested take.
        note: A short fact about the take.
        text: The transcript words spoken inside the take.
        clip_start: Where the preview clip starts, with the handles added.
        clip_end: Where the preview clip ends, with the handles added.
        clip_name: The file name of the preview clip.
    """

    number: int
    start: float
    end: float
    pick: bool
    note: str
    text: str
    clip_start: float
    clip_end: float
    clip_name: str

    @property
    def src(self) -> str:
        """Return the URL of the preview clip."""
        return f"{CLIPS_URL_PREFIX}{self.clip_name}"

    def to_json(self) -> JsonObject:
        """Return the take as the manifest JSON object.

        Returns:
            The JSON object.
        """
        return {
            "n": self.number,
            "start": self.start,
            "end": self.end,
            "pick": self.pick,
            "note": self.note,
            "text": self.text,
            "clip_start": self.clip_start,
            "clip_end": self.clip_end,
            "src": self.src,
        }


@dataclass(frozen=True)
class ManifestRegion:
    """The whole-line clip of a line, which covers all its takes and the footage between them.

    Attributes:
        start: Camera seconds where the region starts.
        end: Camera seconds where the region ends.
        clip_name: The file name of the region clip.
    """

    start: float
    end: float
    clip_name: str

    @property
    def src(self) -> str:
        """Return the URL of the region clip."""
        return f"{CLIPS_URL_PREFIX}{self.clip_name}"

    def to_json(self) -> JsonObject:
        """Return the region as the manifest JSON object.

        Returns:
            The JSON object.
        """
        return {"start": self.start, "end": self.end, "src": self.src}


@dataclass(frozen=True)
class ManifestLine:
    """One line of the script as the page sees it.

    Attributes:
        id: The line id.
        script: The line as written.
        optional: Whether the line may be left out.
        takes: The takes, in file order. May be empty.
        region: The whole-line clip, or None when the line has no takes.
    """

    id: str
    script: str
    optional: bool
    takes: tuple[ManifestTake, ...]
    region: ManifestRegion | None

    def to_json(self) -> JsonObject:
        """Return the line as the manifest JSON object.

        Returns:
            The JSON object.
        """
        region: JsonValue = None if self.region is None else self.region.to_json()
        return {
            "id": self.id,
            "script": self.script,
            "optional": self.optional,
            "takes": [take.to_json() for take in self.takes],
            "region": region,
        }


@dataclass(frozen=True)
class ManifestOption:
    """One option of a question as the page sees it.

    Attributes:
        id: The option id.
        label: The text shown next to the choice.
        note: Longer text shown under the choice.
        pick: Whether this is Claude's suggested answer.
    """

    id: str
    label: str
    note: str
    pick: bool

    def to_json(self) -> JsonObject:
        """Return the option as the manifest JSON object.

        Returns:
            The JSON object.
        """
        return {
            "id": self.id,
            "label": self.label,
            "note": self.note,
            "pick": self.pick,
        }


@dataclass(frozen=True)
class ManifestQuestion:
    """One question as the page sees it.

    Attributes:
        id: The question id.
        text: The question as shown.
        multi: True when more than one option may be chosen.
        options: The options, in the order they are shown.
    """

    id: str
    text: str
    multi: bool
    options: tuple[ManifestOption, ...]

    def to_json(self) -> JsonObject:
        """Return the question as the manifest JSON object.

        Returns:
            The JSON object.
        """
        return {
            "id": self.id,
            "text": self.text,
            "multi": self.multi,
            "options": [option.to_json() for option in self.options],
        }


@dataclass(frozen=True)
class Manifest:
    """Everything the page and the checks need, built from one takes.yaml.

    Attributes:
        title: The page title.
        key: The draft key name.
        source: The footage file name, shown in the intro.
        intro: The intro text.
        duration: The proxy duration in seconds.
        handles: Seconds added before and after each take.
        lines: The lines in file order.
        questions: The questions in file order.
    """

    title: str
    key: str
    source: str
    intro: str
    duration: float
    handles: float
    lines: tuple[ManifestLine, ...]
    questions: tuple[ManifestQuestion, ...]

    def to_json(self) -> JsonObject:
        """Return the manifest as a JSON object.

        Returns:
            The JSON object.
        """
        return {
            "title": self.title,
            "key": self.key,
            "source": self.source,
            "intro": self.intro,
            "duration": self.duration,
            "handles": self.handles,
            "lines": [line.to_json() for line in self.lines],
            "questions": [question.to_json() for question in self.questions],
        }

    def write(self, path: Path) -> None:
        """Write the manifest as indented JSON.

        Args:
            path: The file to write. Its folder must exist.
        """
        text = json.dumps(self.to_json(), ensure_ascii=False, indent=JSON_INDENT)
        path.write_text(text + "\n", encoding=ENCODING)

    def clip_files(self) -> frozenset[str]:
        """Return the names of every clip and poster this manifest uses.

        Returns:
            The file names, videos and posters together.
        """
        names: set[str] = set()
        for line in self.lines:
            for take in line.takes:
                names.add(take.clip_name)
                names.add(ClipNames.poster(take.clip_name))
            if line.region is not None:
                names.add(line.region.clip_name)
                names.add(ClipNames.poster(line.region.clip_name))
        return frozenset(names)


class ManifestBuilder:
    """Turns a validated config, its transcript and the proxy duration into a Manifest."""

    def build(
        self, config: TakesConfig, words: TranscriptWords, duration: float
    ) -> Manifest:
        """Build the manifest.

        Args:
            config: The validated takes.yaml.
            words: The transcript words, for the take excerpts.
            duration: The proxy duration in seconds, from ffprobe.

        Returns:
            The manifest.

        Raises:
            TakepickError: If a take ends after the end of the proxy.
        """
        total = Seconds.rounded(duration)
        lines = tuple(self._line(line, words, config, total) for line in config.lines)
        questions = tuple(
            ManifestQuestion(
                id=question.id,
                text=question.text,
                multi=question.multi,
                options=tuple(
                    ManifestOption(id=o.id, label=o.label, note=o.note, pick=o.pick)
                    for o in question.options
                ),
            )
            for question in config.questions
        )
        return Manifest(
            title=config.title,
            key=config.key,
            source=config.source,
            intro=config.intro,
            duration=total,
            handles=Seconds.rounded(config.handles),
            lines=lines,
            questions=questions,
        )

    def _line(
        self, line: Line, words: TranscriptWords, config: TakesConfig, total: float
    ) -> ManifestLine:
        """Build one line with its takes and region.

        Args:
            line: The validated line.
            words: The transcript words.
            config: The validated takes.yaml.
            total: The rounded proxy duration.

        Returns:
            The manifest line.
        """
        takes = tuple(
            self._take(line, number, take, words, config, total)
            for number, take in enumerate(line.takes, start=1)
        )
        region = self._region(line, takes, config, total)
        return ManifestLine(
            id=line.id,
            script=line.script,
            optional=line.optional,
            takes=takes,
            region=region,
        )

    def _take(
        self,
        line: Line,
        number: int,
        take: Take,
        words: TranscriptWords,
        config: TakesConfig,
        total: float,
    ) -> ManifestTake:
        """Build one take with its clip times and excerpt.

        Args:
            line: The line the take belongs to.
            number: The 1 based take number.
            take: The validated take.
            words: The transcript words.
            config: The validated takes.yaml.
            total: The rounded proxy duration.

        Returns:
            The manifest take.

        Raises:
            TakepickError: If the take ends after the end of the proxy.
        """
        start = Seconds.rounded(take.start)
        end = Seconds.rounded(take.end)
        if end > total:
            raise TakepickError(
                f"line {line.id}, take {number}: end {end:g} is past the proxy duration "
                f"{total:g} seconds"
            )
        clip_start = Seconds.rounded(max(0.0, start - config.handles))
        clip_end = Seconds.rounded(min(total, end + config.handles))
        return ManifestTake(
            number=number,
            start=start,
            end=end,
            pick=take.pick,
            note=take.note,
            text=words.excerpt(start, end),
            clip_start=clip_start,
            clip_end=clip_end,
            clip_name=ClipNames.take(line.id, number, clip_start, clip_end),
        )

    def _region(
        self,
        line: Line,
        takes: tuple[ManifestTake, ...],
        config: TakesConfig,
        total: float,
    ) -> ManifestRegion | None:
        """Build the whole-line region around all takes of a line.

        Args:
            line: The line.
            takes: The manifest takes of the line.
            config: The validated takes.yaml.
            total: The rounded proxy duration.

        Returns:
            The region, or None when the line has no takes.
        """
        if not takes:
            return None
        start = Seconds.rounded(
            max(0.0, min(take.start for take in takes) - config.region_pad)
        )
        end = Seconds.rounded(
            min(total, max(take.end for take in takes) + config.region_pad)
        )
        return ManifestRegion(
            start=start,
            end=end,
            clip_name=ClipNames.whole(line.id, start, end),
        )
