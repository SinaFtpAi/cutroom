"""Load and validate a reel's takes.yaml into frozen dataclasses.

Every error names the field that is wrong, so the file can be fixed without reading code.
Paths in the file are relative to the reel folder, which is the parent of the folder that holds
takes.yaml.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import yaml

ENCODING: Final[str] = "utf-8"
PORT_MINIMUM: Final[int] = 1024
PORT_MAXIMUM: Final[int] = 65535
DEFAULT_HANDLES: Final[float] = 0.4
DEFAULT_REGION_PAD: Final[float] = 2.0
MINIMUM_OPTIONS: Final[int] = 2
# Clip names carry the take number in two digits, so 99 is the most a line can have.
MAXIMUM_TAKES_PER_LINE: Final[int] = 99
SLUG_PATTERN: Final[re.Pattern[str]] = re.compile(r"[a-z0-9-]+")
LINE_ID_PATTERN: Final[re.Pattern[str]] = re.compile(r"[0-9A-Za-z]+")
EDIT_FOLDER: Final[str] = "edit"
WORK_RELATIVE: Final[Path] = Path("tmp", "take-choice")
CLIPS_FOLDER: Final[str] = "clips"
MANIFEST_NAME: Final[str] = "manifest.json"
PAGE_NAME: Final[str] = "picks.html"
CHOICES_NAME: Final[str] = "choices.json"
ROOT_FIELDS: Final[frozenset[str]] = frozenset(
    {
        "title",
        "key",
        "port",
        "source",
        "proxy",
        "transcript",
        "handles",
        "region_pad",
        "intro",
        "questions",
        "lines",
    }
)
LINE_FIELDS: Final[frozenset[str]] = frozenset({"id", "script", "optional", "takes"})
TAKE_FIELDS: Final[frozenset[str]] = frozenset({"start", "end", "pick", "note"})
QUESTION_FIELDS: Final[frozenset[str]] = frozenset({"id", "text", "multi", "options"})
OPTION_FIELDS: Final[frozenset[str]] = frozenset({"id", "label", "note", "pick"})


class TakepickError(Exception):
    """An error the command line prints as one line, without a traceback."""


class ConfigError(TakepickError):
    """A takes.yaml field is missing or does not follow the schema."""


@dataclass(frozen=True)
class Take:
    """One camera range that holds a take of a line.

    Attributes:
        start: Camera seconds where the take starts.
        end: Camera seconds where the take ends.
        pick: Whether this is Claude's suggested take.
        note: A short fact about the take, shown under it on the page.
    """

    start: float
    end: float
    pick: bool
    note: str


@dataclass(frozen=True)
class Line:
    """One line of the script and the takes found for it.

    Attributes:
        id: The line id, letters and digits only, unique in the file.
        script: The line as written.
        optional: Whether the line may be left out of the reel.
        takes: The camera ranges of the takes, in file order. May be empty.
    """

    id: str
    script: str
    optional: bool
    takes: tuple[Take, ...]


@dataclass(frozen=True)
class Option:
    """One answer a question offers.

    Attributes:
        id: The option id, unique within its question.
        label: The text shown next to the choice.
        note: Longer text shown under the choice.
        pick: Whether this is Claude's suggested answer.
    """

    id: str
    label: str
    note: str
    pick: bool


@dataclass(frozen=True)
class Question:
    """A question the owner answers on the page after the lines.

    Attributes:
        id: The question id, unique in the file.
        text: The question as shown.
        multi: True when more than one option may be chosen.
        options: The answers, in the order they are shown.
    """

    id: str
    text: str
    multi: bool
    options: tuple[Option, ...]


@dataclass(frozen=True)
class TakesConfig:
    """A validated takes.yaml.

    Attributes:
        path: The resolved path of the takes.yaml file.
        title: The page title.
        key: Names the browser draft, so two reels never share one.
        port: The loopback port the server listens on.
        source: The footage file, shown in the intro only.
        proxy: The 540 by 960 proxy video, relative to the reel folder.
        transcript: The transcribe or align JSON, relative to the reel folder.
        handles: Seconds added before and after each take in its preview clip.
        region_pad: Seconds around all takes of a line in the whole-line clip.
        intro: The free text shown above the lines.
        questions: The questions after the lines, in file order.
        lines: The lines of the script, in file order.
    """

    path: Path
    title: str
    key: str
    port: int
    source: str
    proxy: str
    transcript: str
    handles: float
    region_pad: float
    intro: str
    questions: tuple[Question, ...]
    lines: tuple[Line, ...]

    @property
    def reel_dir(self) -> Path:
        """Return the reel folder, the parent of the folder that holds takes.yaml."""
        return self.path.parent.parent

    @property
    def edit_dir(self) -> Path:
        """Return the folder that holds the page and the saved choices."""
        return self.reel_dir / EDIT_FOLDER

    @property
    def work_dir(self) -> Path:
        """Return the folder for the manifest, the proxy use and the clips."""
        return self.reel_dir / WORK_RELATIVE

    @property
    def clips_dir(self) -> Path:
        """Return the folder that holds every preview clip and poster."""
        return self.work_dir / CLIPS_FOLDER

    @property
    def manifest_path(self) -> Path:
        """Return the path of the manifest JSON."""
        return self.work_dir / MANIFEST_NAME

    @property
    def page_path(self) -> Path:
        """Return the path of the generated page."""
        return self.edit_dir / PAGE_NAME

    @property
    def choices_path(self) -> Path:
        """Return the path of the saved choices."""
        return self.edit_dir / CHOICES_NAME

    @property
    def proxy_path(self) -> Path:
        """Return the path of the proxy video."""
        return self.reel_dir / self.proxy

    @property
    def transcript_path(self) -> Path:
        """Return the path of the transcript JSON."""
        return self.reel_dir / self.transcript


class Section:
    """One YAML mapping, read field by field with the field's path in every error.

    Args:
        value: The decoded YAML value, which must be a mapping.
        where: The path of this mapping, such as ``lines[0].takes[1]``. Empty at the top level.
        allowed: The field names this mapping accepts. Any other name is an error.

    Raises:
        ConfigError: If the value is not a mapping or has a field that is not allowed.
    """

    def __init__(self, value: object, where: str, allowed: frozenset[str]) -> None:
        """Check the mapping has only allowed field names.

        Args:
            value: The decoded YAML value.
            where: The path of this mapping.
            allowed: The field names this mapping accepts.

        Raises:
            ConfigError: If the value is not a mapping or has an unknown field.
        """
        if not isinstance(value, dict):
            raise ConfigError(f"{where or 'takes.yaml'} must be a mapping")
        for name in value:
            if str(name) not in allowed:
                raise ConfigError(
                    f"{self._path_of(where, str(name))} is not a known field"
                )
        self._values: dict[object, object] = value
        self._where = where

    def path(self, name: str) -> str:
        """Return the path of one field of this mapping, for error messages.

        Args:
            name: The field name.

        Returns:
            The dotted path, such as ``lines[0].takes[1].start``.
        """
        return self._path_of(self._where, name)

    def text(
        self,
        name: str,
        *,
        default: str | None = None,
        pattern: re.Pattern[str] | None = None,
    ) -> str:
        """Return a string field.

        Args:
            name: The field name.
            default: The value when the field is absent. None makes the field required, and
                a required string must not be blank.
            pattern: A pattern the whole value must match, when given.

        Returns:
            The string value.

        Raises:
            ConfigError: If the field is missing, not a string, blank or does not match.
        """
        if name not in self._values:
            if default is None:
                raise ConfigError(f"{self.path(name)} is required")
            return default
        value = self._values[name]
        if not isinstance(value, str):
            raise ConfigError(f"{self.path(name)} must be a string")
        if default is None and not value.strip():
            raise ConfigError(f"{self.path(name)} must not be empty")
        if pattern is not None and not pattern.fullmatch(value):
            raise ConfigError(f"{self.path(name)} must match {pattern.pattern}")
        return value

    def identifier(self, name: str, pattern: re.Pattern[str]) -> str:
        """Return an id field, converting a number to text first.

        YAML reads an id such as ``1`` as a number, so a number is accepted and kept as text.

        Args:
            name: The field name.
            pattern: The pattern the id must match.

        Returns:
            The id as text.

        Raises:
            ConfigError: If the field is missing or the id does not match the pattern.
        """
        if name not in self._values:
            raise ConfigError(f"{self.path(name)} is required")
        value = self._values[name]
        if isinstance(value, int) and not isinstance(value, bool):
            value = str(value)
        if not isinstance(value, str):
            raise ConfigError(f"{self.path(name)} must be a string or a number")
        if not pattern.fullmatch(value):
            raise ConfigError(f"{self.path(name)} must match {pattern.pattern}")
        return value

    def number(
        self, name: str, *, default: float | None = None, minimum: float = 0.0
    ) -> float:
        """Return a number field as a float.

        Args:
            name: The field name.
            default: The value when the field is absent. None makes the field required.
            minimum: The smallest value allowed.

        Returns:
            The number as a float.

        Raises:
            ConfigError: If the field is missing, not a number or below the minimum.
        """
        if name not in self._values:
            if default is None:
                raise ConfigError(f"{self.path(name)} is required")
            return default
        value = self._values[name]
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise ConfigError(f"{self.path(name)} must be a number")
        if value < minimum:
            raise ConfigError(f"{self.path(name)} must be at least {minimum:g}")
        return float(value)

    def integer(self, name: str, *, minimum: int, maximum: int) -> int:
        """Return a required whole-number field.

        Args:
            name: The field name.
            minimum: The smallest value allowed.
            maximum: The largest value allowed.

        Returns:
            The number.

        Raises:
            ConfigError: If the field is missing, not a whole number or out of range.
        """
        if name not in self._values:
            raise ConfigError(f"{self.path(name)} is required")
        value = self._values[name]
        if isinstance(value, bool) or not isinstance(value, int):
            raise ConfigError(f"{self.path(name)} must be a whole number")
        if not minimum <= value <= maximum:
            raise ConfigError(f"{self.path(name)} must be from {minimum} to {maximum}")
        return value

    def flag(self, name: str) -> bool:
        """Return a true or false field, false when absent.

        Args:
            name: The field name.

        Returns:
            The flag.

        Raises:
            ConfigError: If the field is present but not true or false.
        """
        if name not in self._values:
            return False
        value = self._values[name]
        if not isinstance(value, bool):
            raise ConfigError(f"{self.path(name)} must be true or false")
        return value

    def items(
        self, name: str, *, required: bool = True, minimum: int = 0
    ) -> list[object]:
        """Return a list field.

        Args:
            name: The field name.
            required: Whether the field must be present. An absent optional list is empty.
            minimum: The fewest entries allowed.

        Returns:
            The entries of the list.

        Raises:
            ConfigError: If the field is missing, not a list or has too few entries.
        """
        if name not in self._values:
            if required:
                raise ConfigError(f"{self.path(name)} is required")
            return []
        value = self._values[name]
        if not isinstance(value, list):
            raise ConfigError(f"{self.path(name)} must be a list")
        if len(value) < minimum:
            raise ConfigError(f"{self.path(name)} needs at least {minimum} entries")
        return list(value)

    @staticmethod
    def _path_of(where: str, name: str) -> str:
        """Join a mapping path and a field name.

        Args:
            where: The path of the mapping, empty at the top level.
            name: The field name.

        Returns:
            The dotted path.
        """
        return f"{where}.{name}" if where else name


class ConfigLoader:
    """Reads takes.yaml and returns a validated TakesConfig."""

    def load(self, path: Path) -> TakesConfig:
        """Read, parse and validate a takes.yaml file.

        Args:
            path: The takes.yaml file, absolute or relative to the current folder.

        Returns:
            The validated configuration, with its path resolved.

        Raises:
            ConfigError: If the file cannot be read, is not YAML or breaks the schema.
        """
        resolved = path.resolve()
        try:
            text = resolved.read_text(encoding=ENCODING)
        except OSError as error:
            raise ConfigError(
                f"cannot read {resolved}: {error.strerror or error}"
            ) from error
        try:
            raw: object = yaml.safe_load(text)
        except yaml.YAMLError as error:
            raise ConfigError(f"{resolved} is not valid YAML: {error}") from error
        root = Section(raw, "", ROOT_FIELDS)
        return TakesConfig(
            path=resolved,
            title=root.text("title"),
            key=root.text("key", pattern=SLUG_PATTERN),
            port=root.integer("port", minimum=PORT_MINIMUM, maximum=PORT_MAXIMUM),
            source=root.text("source"),
            proxy=root.text("proxy"),
            transcript=root.text("transcript"),
            handles=root.number("handles", default=DEFAULT_HANDLES),
            region_pad=root.number("region_pad", default=DEFAULT_REGION_PAD),
            intro=root.text("intro"),
            questions=self._questions(root.items("questions", required=False)),
            lines=self._lines(root.items("lines", minimum=1)),
        )

    def _lines(self, items: list[object]) -> tuple[Line, ...]:
        """Validate the list of lines.

        Args:
            items: The raw entries of the ``lines`` list.

        Returns:
            The lines, in file order.

        Raises:
            ConfigError: If a line is invalid or an id is used twice.
        """
        seen: set[str] = set()
        lines: list[Line] = []
        for index, item in enumerate(items):
            where = f"lines[{index}]"
            section = Section(item, where, LINE_FIELDS)
            line_id = section.identifier("id", LINE_ID_PATTERN)
            if line_id in seen:
                raise ConfigError(
                    f"{where}.id: the line id {line_id} is used more than once"
                )
            seen.add(line_id)
            lines.append(
                Line(
                    id=line_id,
                    script=section.text("script"),
                    optional=section.flag("optional"),
                    takes=self._takes(section.items("takes"), where),
                )
            )
        return tuple(lines)

    def _takes(self, items: list[object], where: str) -> tuple[Take, ...]:
        """Validate the takes of one line.

        Args:
            items: The raw entries of the ``takes`` list.
            where: The path of the line, such as ``lines[0]``.

        Returns:
            The takes, in file order.

        Raises:
            ConfigError: If a take is invalid, there are too many or two are picked.
        """
        path = f"{where}.takes"
        if len(items) > MAXIMUM_TAKES_PER_LINE:
            raise ConfigError(
                f"{path} has more than {MAXIMUM_TAKES_PER_LINE} entries, "
                "the most the segment names allow"
            )
        takes: list[Take] = []
        for index, item in enumerate(items):
            take_where = f"{path}[{index}]"
            section = Section(item, take_where, TAKE_FIELDS)
            start = section.number("start")
            end = section.number("end")
            if not start < end:
                raise ConfigError(f"{take_where}.end must be after {take_where}.start")
            takes.append(
                Take(
                    start=start,
                    end=end,
                    pick=section.flag("pick"),
                    note=section.text("note", default=""),
                )
            )
        if sum(take.pick for take in takes) > 1:
            raise ConfigError(f"{path}: only one take can have pick: true")
        return tuple(takes)

    def _questions(self, items: list[object]) -> tuple[Question, ...]:
        """Validate the optional list of questions.

        Args:
            items: The raw entries of the ``questions`` list.

        Returns:
            The questions, in file order.

        Raises:
            ConfigError: If a question is invalid or an id is used twice.
        """
        seen: set[str] = set()
        questions: list[Question] = []
        for index, item in enumerate(items):
            where = f"questions[{index}]"
            section = Section(item, where, QUESTION_FIELDS)
            question_id = section.text("id", pattern=SLUG_PATTERN)
            if question_id in seen:
                raise ConfigError(
                    f"{where}.id: the question id {question_id} is used twice"
                )
            seen.add(question_id)
            multi = section.flag("multi")
            options = self._options(
                section.items("options", minimum=MINIMUM_OPTIONS), f"{where}.options"
            )
            if not multi and sum(option.pick for option in options) > 1:
                raise ConfigError(
                    f"{where}.options: only one option can have pick: true "
                    "unless multi is true"
                )
            questions.append(
                Question(
                    id=question_id,
                    text=section.text("text"),
                    multi=multi,
                    options=options,
                )
            )
        return tuple(questions)

    def _options(self, items: list[object], where: str) -> tuple[Option, ...]:
        """Validate the options of one question.

        Args:
            items: The raw entries of the ``options`` list.
            where: The path of the options list.

        Returns:
            The options, in file order.

        Raises:
            ConfigError: If an option is invalid or an id is used twice.
        """
        seen: set[str] = set()
        options: list[Option] = []
        for index, item in enumerate(items):
            option_where = f"{where}[{index}]"
            section = Section(item, option_where, OPTION_FIELDS)
            option_id = section.text("id", pattern=SLUG_PATTERN)
            if option_id in seen:
                raise ConfigError(
                    f"{option_where}.id: the option id {option_id} is used twice"
                )
            seen.add(option_id)
            options.append(
                Option(
                    id=option_id,
                    label=section.text("label"),
                    note=section.text("note", default=""),
                    pick=section.flag("pick"),
                )
            )
        return tuple(options)
