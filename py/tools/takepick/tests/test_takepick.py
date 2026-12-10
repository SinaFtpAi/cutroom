"""Tests for takepick. They never start ffmpeg and never touch the network."""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

import pytest
from takepick.choices import ChoicesError, ChoicesValidator
from takepick.cli import TakepickCli
from takepick.config import ConfigError, ConfigLoader, TakepickError, TakesConfig
from takepick.manifest import (
    Manifest,
    ManifestBuilder,
    TimedWord,
    TranscriptWords,
)
from takepick.page import PageWriter
from takepick.server import PicksServer

PROXY_DURATION: float = 391.29

BASE_YAML = """title: "Test reel, the even alleys"
key: test-reel
port: 8768
source: footage/TEST.MOV
proxy: tmp/take-choice/proxy.mp4
transcript: transcripts/TEST.json
handles: 0.4
region_pad: 2.0
intro: "Pick one take per line."
questions:
  - id: layout
    text: "Which layout for the graphics?"
    options:
      - {id: split, label: "Graphic on top, face below", pick: true}
      - {id: full, label: "Full frame", note: "no graphic"}
lines:
  - id: 1
    script: "سلام SQLite"
    takes:
      - {start: 12.30, end: 15.80}
      - {start: 20.10, end: 24.00, pick: true, note: "short fact"}
  - id: "2"
    script: "خط دوم"
    optional: true
    takes: []
"""

TRANSCRIPT = {
    "segments": [
        {
            "words": [
                {"text": "سلام", "start": 12.5, "end": 13.0},
                {"text": "SQLite", "start": 13.1, "end": 14.0},
                {"text": "late", "start": 15.9, "end": 16.2},
            ]
        }
    ]
}


class FakeRunner:
    """Records every command and writes the output file that ffmpeg would write."""

    def __init__(self) -> None:
        """Start with no commands recorded."""
        self.commands: list[list[str]] = []

    def run(self, command: Sequence[str]) -> str:
        """Record a command. ffprobe answers with the test duration, ffmpeg writes its output.

        Args:
            command: The program and its arguments.

        Returns:
            The duration for ffprobe, empty text otherwise.
        """
        self.commands.append(list(command))
        if command[0] == "ffprobe":
            return f"{PROXY_DURATION}\n"
        Path(command[-1]).write_bytes(b"fake")
        return ""

    def clip_commands(self) -> list[list[str]]:
        """Return the commands that encode a video clip.

        Returns:
            The commands that contain the video codec option.
        """
        return [command for command in self.commands if "libx264" in command]

    def poster_commands(self) -> list[list[str]]:
        """Return the commands that write a poster still.

        Returns:
            The commands that take a single frame.
        """
        return [command for command in self.commands if "-frames:v" in command]


def make_reel(root: Path, yaml_text: str = BASE_YAML) -> Path:
    """Create a reel folder with takes.yaml, a transcript and a stand-in proxy.

    Args:
        root: The folder to create the reel in.
        yaml_text: The takes.yaml text.

    Returns:
        The path of takes.yaml.
    """
    reel = root / "reel"
    edit = reel / "edit"
    edit.mkdir(parents=True)
    (reel / "transcripts").mkdir()
    proxy = reel / "tmp" / "take-choice" / "proxy.mp4"
    proxy.parent.mkdir(parents=True)
    proxy.write_bytes(b"proxy")
    (reel / "transcripts" / "TEST.json").write_text(
        json.dumps(TRANSCRIPT), encoding="utf-8"
    )
    yaml_path = edit / "takes.yaml"
    yaml_path.write_text(yaml_text, encoding="utf-8")
    return yaml_path


def build_manifest(config: TakesConfig, duration: float = PROXY_DURATION) -> Manifest:
    """Build the manifest of a config from its transcript file.

    Args:
        config: The validated config.
        duration: The proxy duration in seconds.

    Returns:
        The manifest.
    """
    words = TranscriptWords.from_file(config.transcript_path)
    return ManifestBuilder().build(config, words, duration)


def load_config(yaml_path: Path) -> TakesConfig:
    """Load a config from a file.

    Args:
        yaml_path: The takes.yaml file.

    Returns:
        The validated config.
    """
    return ConfigLoader().load(yaml_path)


# Config.


def test_valid_yaml_loads_and_an_integer_line_id_becomes_text(tmp_path: Path) -> None:
    """A valid file loads, the integer id becomes the string 1 and the defaults apply."""
    config = load_config(make_reel(tmp_path))
    assert [line.id for line in config.lines] == ["1", "2"]
    assert config.lines[0].takes[1].pick is True
    assert config.lines[0].takes[0].note == ""
    assert config.lines[1].optional is True
    assert config.handles == 0.4
    assert config.region_pad == 2.0
    assert config.questions[0].options[0].pick is True


def test_duplicate_line_id_is_rejected(tmp_path: Path) -> None:
    """Two lines with the same id fail and the message names the id field."""
    yaml_path = make_reel(tmp_path, BASE_YAML.replace('id: "2"', "id: 1"))
    with pytest.raises(ConfigError, match=r"lines\[1\]\.id"):
        load_config(yaml_path)


def test_bad_key_is_rejected(tmp_path: Path) -> None:
    """A key with capital letters fails and the message names the key field."""
    yaml_path = make_reel(
        tmp_path, BASE_YAML.replace("key: test-reel", "key: Test_Reel")
    )
    with pytest.raises(ConfigError, match=r"^key must match"):
        load_config(yaml_path)


def test_take_start_not_before_end_is_rejected(tmp_path: Path) -> None:
    """A take whose end is not after its start fails and names the end field."""
    yaml_path = make_reel(
        tmp_path,
        BASE_YAML.replace("{start: 12.30, end: 15.80}", "{start: 15.80, end: 12.30}"),
    )
    with pytest.raises(ConfigError, match=r"takes\[0\]\.end must be after"):
        load_config(yaml_path)


def test_two_picks_in_one_line_are_rejected(tmp_path: Path) -> None:
    """Two takes with pick set in the same line fail and the message names pick."""
    yaml_path = make_reel(
        tmp_path,
        BASE_YAML.replace(
            "{start: 12.30, end: 15.80}", "{start: 12.30, end: 15.80, pick: true}"
        ),
    )
    with pytest.raises(ConfigError, match="only one take can have pick"):
        load_config(yaml_path)


def test_unknown_field_is_rejected(tmp_path: Path) -> None:
    """A field the schema does not know fails and is named."""
    yaml_path = make_reel(tmp_path, BASE_YAML + "colour: red\n")
    with pytest.raises(ConfigError, match="colour is not a known field"):
        load_config(yaml_path)


# Manifest.


def test_excerpt_picks_words_by_midpoint(tmp_path: Path) -> None:
    """A word counts when its midpoint is inside the take, so a word that ends after it does not."""
    config = load_config(make_reel(tmp_path))
    words = TranscriptWords.from_file(config.transcript_path)
    assert words.excerpt(12.3, 15.8) == "سلام SQLite"


def test_excerpt_uses_the_midpoint_of_a_straddling_word() -> None:
    """A word that starts before the take but has its midpoint inside it is included."""
    words = TranscriptWords(
        (
            TimedWord(text="before", start=11.5, end=13.5),
            TimedWord(text="inside", start=14.0, end=16.0),
            TimedWord(text="after", start=15.9, end=16.5),
        )
    )
    assert words.excerpt(12.3, 15.8) == "before inside"


def test_clip_names_and_region_follow_the_rules(tmp_path: Path) -> None:
    """Names use centiseconds of the handled times, and the region uses the padded takes."""
    manifest = build_manifest(load_config(make_reel(tmp_path)))
    line = manifest.lines[0]
    first = line.takes[0]
    assert first.clip_start == 11.9
    assert first.clip_end == 16.2
    assert first.clip_name == "1-01-001190-001620.mp4"
    assert first.src == "/clips/1-01-001190-001620.mp4"
    assert line.takes[1].clip_name == "1-02-001970-002440.mp4"
    assert line.region is not None
    assert line.region.start == 10.3
    assert line.region.end == 26.0
    assert line.region.clip_name == "1-whole-001030-002600.mp4"
    assert first.text == "سلام SQLite"


def test_clip_times_are_clamped_at_zero_and_at_the_duration(tmp_path: Path) -> None:
    """A take near the start or the end gets a clip that stops at 0 or at the proxy duration."""
    yaml_text = BASE_YAML.replace(
        "{start: 12.30, end: 15.80}", "{start: 0.20, end: 3.00}"
    ).replace(
        '{start: 20.10, end: 24.00, pick: true, note: "short fact"}',
        "{start: 388.00, end: 391.00}",
    )
    manifest = build_manifest(load_config(make_reel(tmp_path, yaml_text)))
    first = manifest.lines[0].takes[0]
    assert first.clip_start == 0.0
    assert first.clip_name == "1-01-000000-000340.mp4"
    last = manifest.lines[0].takes[1]
    assert last.clip_end == PROXY_DURATION
    assert last.clip_name == "1-02-038760-039129.mp4"
    region = manifest.lines[0].region
    assert region is not None
    assert region.clip_name == "1-whole-000000-039129.mp4"


def test_region_is_null_when_a_line_has_no_takes(tmp_path: Path) -> None:
    """A line with no takes has no region and no clip names."""
    manifest = build_manifest(load_config(make_reel(tmp_path)))
    empty = manifest.lines[1]
    assert empty.takes == ()
    assert empty.region is None
    document = manifest.to_json()
    lines_value = document["lines"]
    assert isinstance(lines_value, list)
    second_line = lines_value[1]
    assert isinstance(second_line, dict)
    assert second_line["region"] is None


def test_take_past_the_proxy_duration_is_rejected(tmp_path: Path) -> None:
    """A take that ends after the proxy fails and the message names the line and take."""
    yaml_text = BASE_YAML.replace(
        "{start: 12.30, end: 15.80}", "{start: 12.30, end: 400.00}"
    )
    config = load_config(make_reel(tmp_path, yaml_text))
    with pytest.raises(TakepickError, match="line 1, take 1: end 400 is past"):
        build_manifest(config)


# Choices validator.


def valid_choices() -> dict[str, object]:
    """Return a choices object that matches the test reel.

    Returns:
        The object, as the page posts it.
    """
    return {
        "lines": {
            "1": {"choice": "take", "take": 2, "start": 20.1, "end": 24.0, "note": ""},
            "2": {"choice": "skip", "note": ""},
        },
        "answers": {"layout": {"options": ["split"], "note": ""}},
    }


def validator_for(tmp_path: Path) -> ChoicesValidator:
    """Return a validator for the test reel.

    Args:
        tmp_path: The folder to create the reel in.

    Returns:
        The validator.
    """
    return ChoicesValidator(build_manifest(load_config(make_reel(tmp_path))))


def test_a_valid_choices_object_passes(tmp_path: Path) -> None:
    """The object the page posts is accepted unchanged."""
    assert validator_for(tmp_path).validate(valid_choices()) == valid_choices()


@pytest.mark.parametrize(
    "mutate",
    [
        pytest.param(
            lambda body: body["lines"]["1"].update(take=5),
            id="take-number-out-of-range",
        ),
        pytest.param(
            lambda body: body["lines"]["1"].update(start=20.5),
            id="take-start-does-not-match",
        ),
        pytest.param(
            lambda body: body["lines"].update(
                {"1": {"choice": "other", "start": 1.0, "end": 400.0, "note": ""}}
            ),
            id="other-end-past-duration",
        ),
        pytest.param(
            lambda body: body["lines"]["2"].update(start=1.0),
            id="skip-with-extra-keys",
        ),
        pytest.param(
            lambda body: body["lines"].pop("2"),
            id="missing-line-id",
        ),
        pytest.param(
            lambda body: body["answers"]["layout"].update(options=["split", "full"]),
            id="radio-question-with-two-options",
        ),
        pytest.param(
            lambda body: body["answers"]["layout"].update(options=["nope"]),
            id="unknown-option-id",
        ),
    ],
)
def test_invalid_choices_are_rejected(
    tmp_path: Path, mutate: Callable[[dict[str, object]], object]
) -> None:
    """Each broken rule is rejected with ChoicesError."""
    body = valid_choices()
    mutate(body)
    with pytest.raises(ChoicesError):
        validator_for(tmp_path).validate(body)


# Clips and commands.


def test_clips_render_once_and_existing_files_are_skipped(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Two takes and a region make three clips and posters; a second run renders nothing new."""
    yaml_path = make_reel(tmp_path)
    runner = FakeRunner()
    assert TakepickCli(runner).run(["build", str(yaml_path), "--clips"]) == 0
    assert len(runner.clip_commands()) == 3
    assert len(runner.poster_commands()) == 3
    assert "4.300000" in runner.clip_commands()[0]
    output = capsys.readouterr().out
    assert "1: 2 takes + whole line ready" in output
    assert "2: no takes, nothing to render" in output

    assert TakepickCli(runner).run(["build", str(yaml_path), "--clips"]) == 0
    assert len(runner.clip_commands()) == 3
    assert len(runner.poster_commands()) == 3

    clips_dir = tmp_path / "reel" / "tmp" / "take-choice" / "clips"
    (clips_dir / "1-01-001190-001620.mp4").unlink()
    assert TakepickCli(runner).run(["build", str(yaml_path), "--clips"]) == 0
    assert len(runner.clip_commands()) == 4


def test_prune_deletes_only_unreferenced_clip_names(tmp_path: Path) -> None:
    """A stale clip and its poster are deleted; an unrelated file and a part file are kept."""
    yaml_path = make_reel(tmp_path)
    runner = FakeRunner()
    assert TakepickCli(runner).run(["build", str(yaml_path), "--clips"]) == 0
    clips_dir = tmp_path / "reel" / "tmp" / "take-choice" / "clips"
    stale = clips_dir / "1-09-000100-000200.mp4"
    stale_poster = clips_dir / "1-09-000100-000200.jpg"
    unrelated = clips_dir / "notes.txt"
    part = clips_dir / "1-09-000100-000200.part.mp4"
    for path in (stale, stale_poster, unrelated, part):
        path.write_bytes(b"x")
    assert TakepickCli(runner).run(["build", str(yaml_path), "--prune"]) == 0
    assert not stale.exists()
    assert not stale_poster.exists()
    assert unrelated.exists()
    assert part.exists()
    assert (clips_dir / "1-01-001190-001620.mp4").exists()


def test_read_without_saved_choices_exits_with_one(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Without choices.json, read prints the fixed message and returns 1."""
    yaml_path = make_reel(tmp_path)
    assert TakepickCli(FakeRunner()).run(["read", str(yaml_path)]) == 1
    assert "no choices saved yet" in capsys.readouterr().err


def test_read_prints_one_row_per_line_and_question(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The saved take shows its number, times and length; the question shows its option."""
    yaml_path = make_reel(tmp_path)
    choices_path = tmp_path / "reel" / "edit" / "choices.json"
    choices_path.write_text(json.dumps(valid_choices()), encoding="utf-8")
    assert TakepickCli(FakeRunner()).run(["read", str(yaml_path)]) == 0
    output = capsys.readouterr().out
    header = [cell.strip() for cell in output.splitlines()[0].split("|")]
    assert header == ["id", "choice", "take", "start", "end", "length", "note"]
    assert "1  | take   | 2    | 20.10 | 24.00 | 3.90   |" in output
    assert "layout   | split" in output


def test_score_prints_one_row_per_take_with_its_line_coverage(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The score command ranks each take against its written line."""
    yaml_path = make_reel(tmp_path)
    assert TakepickCli(FakeRunner()).run(["score", str(yaml_path)]) == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("line | take | score | coverage")
    assert any(line.startswith("1 | 1 | 0.875 | 1.00") for line in lines)
    assert any(line.startswith("2 | - |") and "no takes" in line for line in lines)


# Server.


@dataclass(frozen=True)
class RunningServer:
    """A picks server started for one test.

    Attributes:
        base: The address of the server, without a trailing slash.
        clip_name: The name of a clip that exists on disk.
        choices_path: Where the server saves the choices.
    """

    base: str
    clip_name: str
    choices_path: Path


@pytest.fixture
def running_server(tmp_path: Path) -> Iterator[RunningServer]:
    """Start a picks server on a free port for the test reel.

    Args:
        tmp_path: The folder to create the reel in.

    Yields:
        The running server.
    """
    config = load_config(make_reel(tmp_path))
    manifest = build_manifest(config)
    PageWriter().write(manifest, config.page_path)
    config.clips_dir.mkdir(parents=True, exist_ok=True)
    clip_name = manifest.lines[0].takes[0].clip_name
    (config.clips_dir / clip_name).write_bytes(bytes(range(256)))
    server = PicksServer(config, manifest, ("127.0.0.1", 0))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield RunningServer(
        base=f"http://127.0.0.1:{server.server_port}",
        clip_name=clip_name,
        choices_path=config.choices_path,
    )
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)


def fetch(
    url: str, body: bytes | None = None, headers: dict[str, str] | None = None
) -> tuple[int, bytes, dict[str, str]]:
    """Send one request and return the status, body and headers, even for error statuses.

    Args:
        url: The full address.
        body: The request body, which makes the request a POST.
        headers: Extra request headers.

    Returns:
        The status code, the body bytes and the response headers.
    """
    method = "POST" if body is not None else "GET"
    request = urllib.request.Request(
        url, data=body, headers=headers or {}, method=method
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as error:
        return error.code, error.read(), dict(error.headers)


def test_server_answers_the_page_and_empty_choices(
    running_server: RunningServer,
) -> None:
    """The page loads, and with nothing saved the choices read as an empty object."""
    status, body, _ = fetch(f"{running_server.base}/")
    assert status == 200
    assert b"Choose the takes" in body
    status, body, headers = fetch(f"{running_server.base}/choices.json")
    assert status == 200
    assert json.loads(body) == {}
    assert headers["Cache-Control"] == "no-store"


def test_valid_post_saves_and_invalid_post_is_refused(
    running_server: RunningServer,
) -> None:
    """A valid body gets 204 and is stored; an invalid body gets 400 and is not stored."""
    headers = {"Content-Type": "application/json"}
    valid = json.dumps(valid_choices()).encode("utf-8")
    status, _, _ = fetch(f"{running_server.base}/choices", valid, headers)
    assert status == 204
    assert running_server.choices_path.is_file()
    assert (
        json.loads(running_server.choices_path.read_text(encoding="utf-8"))
        == valid_choices()
    )

    broken = dict(
        valid_choices(), lines={"1": {"choice": "take", "take": 9, "note": ""}}
    )
    status, _, _ = fetch(
        f"{running_server.base}/choices", json.dumps(broken).encode("utf-8"), headers
    )
    assert status == 400
    stored = json.loads(running_server.choices_path.read_text(encoding="utf-8"))
    assert stored == valid_choices()


def test_clip_route_refuses_paths_outside_the_clips_folder(
    running_server: RunningServer,
) -> None:
    """A path that climbs out of the clips folder gets 404."""
    status, _, _ = fetch(f"{running_server.base}/clips/../../x")
    assert status == 404


def test_ranged_clip_request_returns_the_requested_bytes(
    running_server: RunningServer,
) -> None:
    """A Range request gets 206 with exactly the bytes asked for."""
    status, body, headers = fetch(
        f"{running_server.base}/clips/{running_server.clip_name}",
        headers={"Range": "bytes=2-5"},
    )
    assert status == 206
    assert body == bytes(range(256))[2:6]
    assert headers["Content-Range"] == "bytes 2-5/256"
    assert headers["Accept-Ranges"] == "bytes"
