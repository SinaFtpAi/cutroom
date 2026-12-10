"""Validate, store and print the choices that the owner saves on the page.

The page posts one object with two keys, ``lines`` and ``answers``. The validator checks it
against the manifest the page was built from, so a choice can only point at a take or a range
that exists. The store replaces the saved file atomically, and the table prints it for reading.
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Final

from takepick.config import ENCODING, TakepickError, TakesConfig
from takepick.manifest import Manifest, ManifestLine

MAXIMUM_BODY_BYTES: Final[int] = 1_000_000
JSON_INDENT: Final[int] = 2
TIME_DECIMALS: Final[int] = 2
FILE_MODE: Final[int] = 0o644
TEMP_PREFIX: Final[str] = ".choices-"
TEMP_SUFFIX: Final[str] = ".tmp"
EMPTY_CHOICES: Final[str] = "{}\n"
EMPTY_CELL: Final[str] = "-"
CHOICE_TAKE: Final[str] = "take"
CHOICE_OTHER: Final[str] = "other"
CHOICE_SKIP: Final[str] = "skip"
TOP_KEYS: Final[frozenset[str]] = frozenset({"lines", "answers"})
TAKE_KEYS: Final[frozenset[str]] = frozenset({"choice", "take", "start", "end", "note"})
OTHER_KEYS: Final[frozenset[str]] = frozenset({"choice", "start", "end", "note"})
SKIP_KEYS: Final[frozenset[str]] = frozenset({"choice", "note"})
ANSWER_KEYS: Final[frozenset[str]] = frozenset({"options", "note"})
LINE_HEADER: Final[tuple[str, ...]] = (
    "id",
    "choice",
    "take",
    "start",
    "end",
    "length",
    "note",
)
QUESTION_HEADER: Final[tuple[str, ...]] = ("question", "chosen option ids", "note")


class ChoicesError(TakepickError):
    """The posted or saved choices do not match the manifest."""


class JsonFields:
    """Reads plain values out of decoded JSON, where every type is only known at run time."""

    @staticmethod
    def number(value: object) -> float | None:
        """Return a JSON number as a float, or None for anything else.

        Args:
            value: The decoded value.

        Returns:
            The number, or None when the value is not a number (a boolean is not one).
        """
        if isinstance(value, bool) or not isinstance(value, int | float):
            return None
        return float(value)

    @staticmethod
    def mapping(value: object, key: str) -> dict[str, object]:
        """Return the object under a key, or an empty object when it is missing or not one.

        Args:
            value: The decoded object to read from.
            key: The key to read.

        Returns:
            The nested object, or an empty dict.
        """
        inner = value.get(key) if isinstance(value, dict) else None
        return inner if isinstance(inner, dict) else {}

    @staticmethod
    def cell(value: object) -> str:
        """Return a value as one line of table text.

        Args:
            value: The decoded value.

        Returns:
            The text, with runs of white space made into single spaces. Missing values
            become a dash.
        """
        if isinstance(value, str):
            return " ".join(value.split())
        if isinstance(value, int) and not isinstance(value, bool):
            return str(value)
        return EMPTY_CELL


class ChoicesValidator:
    """Checks a posted choices object against the manifest it was built from.

    Args:
        manifest: The manifest that the page was built from.
    """

    def __init__(self, manifest: Manifest) -> None:
        """Keep the parts of the manifest the checks need.

        Args:
            manifest: The manifest that the page was built from.
        """
        self._duration = manifest.duration
        self._lines = {line.id: line for line in manifest.lines}
        self._questions = {question.id: question for question in manifest.questions}

    def validate(self, data: object) -> dict[str, object]:
        """Check the whole posted object.

        Args:
            data: The decoded JSON body.

        Returns:
            The same object, ready to store.

        Raises:
            ChoicesError: If any part of the object breaks the rules. The message names the
                first field that is wrong.
        """
        if not isinstance(data, dict):
            raise ChoicesError("body must be a JSON object")
        if set(data) != TOP_KEYS:
            raise ChoicesError("body must have exactly the keys lines and answers")
        lines = data["lines"]
        if not isinstance(lines, dict) or set(lines) != set(self._lines):
            raise ChoicesError("lines must have exactly one entry for each line id")
        for line_id, choice in lines.items():
            self._check_line(str(line_id), choice)
        answers = data["answers"]
        if not isinstance(answers, dict) or set(answers) != set(self._questions):
            raise ChoicesError(
                "answers must have exactly one entry for each question id"
            )
        for question_id, answer in answers.items():
            self._check_answer(str(question_id), answer)
        return data

    def _check_line(self, line_id: str, choice: object) -> None:
        """Check the choice of one line.

        Args:
            line_id: The line id.
            choice: The decoded choice.

        Raises:
            ChoicesError: If the choice breaks a rule.
        """
        where = f"lines.{line_id}"
        if not isinstance(choice, dict):
            raise ChoicesError(f"{where} must be an object")
        if not isinstance(choice.get("note"), str):
            raise ChoicesError(f"{where}.note must be a string")
        kind = choice.get("choice")
        if kind == CHOICE_TAKE:
            self._check_take(where, self._lines[line_id], choice)
        elif kind == CHOICE_OTHER:
            self._check_other(where, choice)
        elif kind == CHOICE_SKIP:
            self._check_keys(where, choice, SKIP_KEYS)
        else:
            raise ChoicesError(f"{where}.choice must be take, other or skip")

    def _check_take(
        self, where: str, line: ManifestLine, choice: dict[str, object]
    ) -> None:
        """Check a choice that picks one of the takes of a line.

        Args:
            where: The path of the choice, for the message.
            line: The manifest line.
            choice: The decoded choice.

        Raises:
            ChoicesError: If the take number is out of range or the times differ from it.
        """
        takes = line.takes
        self._check_keys(where, choice, TAKE_KEYS)
        number = choice["take"]
        if isinstance(number, bool) or not isinstance(number, int):
            raise ChoicesError(f"{where}.take must be a whole number")
        if not 1 <= number <= len(takes):
            raise ChoicesError(f"{where}.take must be from 1 to {len(takes)}")
        take = takes[number - 1]
        if JsonFields.number(choice["start"]) != take.start:
            raise ChoicesError(f"{where}.start must be the start of take {number}")
        if JsonFields.number(choice["end"]) != take.end:
            raise ChoicesError(f"{where}.end must be the end of take {number}")

    def _check_other(self, where: str, choice: dict[str, object]) -> None:
        """Check a choice that gives its own range.

        Args:
            where: The path of the choice, for the message.
            choice: The decoded choice.

        Raises:
            ChoicesError: If the range is not inside the proxy.
        """
        self._check_keys(where, choice, OTHER_KEYS)
        start = JsonFields.number(choice["start"])
        end = JsonFields.number(choice["end"])
        if start is None or end is None or not 0 <= start < end <= self._duration:
            raise ChoicesError(
                f"{where}: start and end must be numbers with "
                f"0 <= start < end <= {self._duration:g}"
            )

    def _check_answer(self, question_id: str, answer: object) -> None:
        """Check the answer to one question.

        Args:
            question_id: The question id.
            answer: The decoded answer.

        Raises:
            ChoicesError: If the options are unknown, repeated or the wrong number.
        """
        where = f"answers.{question_id}"
        question = self._questions[question_id]
        if not isinstance(answer, dict):
            raise ChoicesError(f"{where} must be an object")
        self._check_keys(where, answer, ANSWER_KEYS)
        if not isinstance(answer["note"], str):
            raise ChoicesError(f"{where}.note must be a string")
        options = answer["options"]
        if not isinstance(options, list) or not all(
            isinstance(option, str) for option in options
        ):
            raise ChoicesError(f"{where}.options must be a list of option ids")
        valid = {option.id for option in question.options}
        for option in options:
            if option not in valid:
                raise ChoicesError(
                    f"{where}.options has the unknown option id {option}"
                )
        if len(set(options)) != len(options):
            raise ChoicesError(f"{where}.options lists the same option twice")
        if not options:
            raise ChoicesError(f"{where}.options needs at least one option")
        if not question.multi and len(options) != 1:
            raise ChoicesError(
                f"{where}.options must hold exactly one option, multi is false"
            )

    @staticmethod
    def _check_keys(where: str, value: dict[str, object], keys: frozenset[str]) -> None:
        """Check that an object has exactly the expected keys.

        Args:
            where: The path of the object, for the message.
            value: The decoded object.
            keys: The only keys it may have.

        Raises:
            ChoicesError: If a key is missing or extra.
        """
        if set(value) != keys:
            raise ChoicesError(
                f"{where} must have exactly the keys {', '.join(sorted(keys))}"
            )


class ChoicesStore:
    """Reads and replaces choices.json.

    A lock serialises the reads and writes. A write goes to a temp file in the same folder and
    is renamed over the old file, so a reader never sees half a file.

    Args:
        path: The choices.json file.
    """

    def __init__(self, path: Path) -> None:
        """Remember the file and create the lock.

        Args:
            path: The choices.json file.
        """
        self._path = path
        self._lock = threading.Lock()

    def exists(self) -> bool:
        """Return whether choices have been saved.

        Returns:
            True when the file exists.
        """
        with self._lock:
            return self._path.is_file()

    def read_bytes(self) -> bytes:
        """Return the saved choices exactly as stored, or an empty object when none are saved.

        Returns:
            The bytes of the file, or ``{}`` when it is missing.
        """
        with self._lock:
            if not self._path.is_file():
                return EMPTY_CHOICES.encode(ENCODING)
            return self._path.read_bytes()

    def load(self) -> object:
        """Return the saved choices as decoded JSON.

        Returns:
            The decoded value, or an empty object when none are saved.

        Raises:
            TakepickError: If the saved file is not valid JSON.
        """
        try:
            return json.loads(self.read_bytes())
        except json.JSONDecodeError as error:
            raise TakepickError(f"{self._path} is not valid JSON: {error}") from error

    def write(self, choices: dict[str, object]) -> None:
        """Replace the saved choices.

        Args:
            choices: The full state to store. It must already be validated.
        """
        with self._lock:
            self._replace(choices)

    def _replace(self, choices: dict[str, object]) -> None:
        """Write the choices to a temp file, then rename it over the saved file.

        Args:
            choices: The state to store.
        """
        text = json.dumps(choices, ensure_ascii=False, indent=JSON_INDENT) + "\n"
        file_descriptor, temp_name = tempfile.mkstemp(
            dir=self._path.parent, prefix=TEMP_PREFIX, suffix=TEMP_SUFFIX
        )
        temp_path = Path(temp_name)
        try:
            with os.fdopen(file_descriptor, "w", encoding=ENCODING) as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(temp_path, FILE_MODE)
            os.replace(temp_path, self._path)
        except BaseException:
            temp_path.unlink(missing_ok=True)
            raise


class ChoicesTable:
    """Formats the saved choices as the plain tables that ``takepick read`` prints.

    Args:
        config: The validated takes.yaml, which sets the row order.
    """

    def __init__(self, config: TakesConfig) -> None:
        """Keep the config for its line and question order.

        Args:
            config: The validated takes.yaml.
        """
        self._config = config

    def render(self, saved: object) -> str:
        """Return the line table, then the question table when there are questions.

        Args:
            saved: The decoded choices.json. Missing parts show a dash.

        Returns:
            The tables as text.
        """
        lines = JsonFields.mapping(saved, "lines")
        answers = JsonFields.mapping(saved, "answers")
        line_rows = [
            self._line_row(line.id, lines.get(line.id)) for line in self._config.lines
        ]
        blocks = [self._table(LINE_HEADER, line_rows)]
        if self._config.questions:
            question_rows = [
                self._question_row(question.id, answers.get(question.id))
                for question in self._config.questions
            ]
            blocks.append(self._table(QUESTION_HEADER, question_rows))
        return "\n\n".join(blocks)

    def _line_row(self, line_id: str, entry: object) -> list[str]:
        """Return the table cells of one line.

        Args:
            line_id: The line id.
            entry: The saved choice of the line, if any.

        Returns:
            The cells in header order.
        """
        if not isinstance(entry, dict):
            return [line_id] + [EMPTY_CELL] * (len(LINE_HEADER) - 1)
        start = JsonFields.number(entry.get("start"))
        end = JsonFields.number(entry.get("end"))
        length = (
            f"{end - start:.{TIME_DECIMALS}f}"
            if start is not None and end is not None
            else EMPTY_CELL
        )
        return [
            line_id,
            JsonFields.cell(entry.get("choice")),
            JsonFields.cell(entry.get("take")),
            self._time(start),
            self._time(end),
            length,
            JsonFields.cell(entry.get("note")),
        ]

    def _question_row(self, question_id: str, entry: object) -> list[str]:
        """Return the table cells of one question.

        Args:
            question_id: The question id.
            entry: The saved answer, if any.

        Returns:
            The cells in header order.
        """
        if not isinstance(entry, dict):
            return [question_id, EMPTY_CELL, EMPTY_CELL]
        options = entry.get("options")
        chosen = (
            ", ".join(JsonFields.cell(option) for option in options)
            if isinstance(options, list)
            else EMPTY_CELL
        )
        return [question_id, chosen, JsonFields.cell(entry.get("note"))]

    @staticmethod
    def _time(seconds: float | None) -> str:
        """Format a time with two decimals, or a dash when it is missing.

        Args:
            seconds: The time, or None.

        Returns:
            The text of the time.
        """
        return EMPTY_CELL if seconds is None else f"{seconds:.{TIME_DECIMALS}f}"

    @staticmethod
    def _table(header: tuple[str, ...], rows: list[list[str]]) -> str:
        """Lay out rows with columns padded to the widest cell.

        Args:
            header: The column names.
            rows: The rows, each with one cell per column.

        Returns:
            The header line and the row lines.
        """
        all_rows = [list(header), *rows]
        widths = [
            max(len(row[column]) for row in all_rows) for column in range(len(header))
        ]

        def format_row(row: list[str]) -> str:
            cells = [cell.ljust(width) for cell, width in zip(row, widths, strict=True)]
            return " | ".join(cells).rstrip()

        return "\n".join(format_row(row) for row in all_rows)
