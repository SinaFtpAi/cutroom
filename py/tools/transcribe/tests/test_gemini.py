from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from conftest import FakeLoader
from transcribe.config import DEFAULT_CONFIG, SettingsLoader
from transcribe.engines import gemini
from transcribe.engines.gemini import GeminiTranscriber, spread_words
from transcribe.glossary import Glossary


class FakePost:
    """Answers the chat call with a fixed reply and keeps what was sent."""

    def __init__(self, content: str, usage: dict[str, Any] | None = None) -> None:
        self.content = content
        self.usage = usage
        self.calls: list[tuple[str, dict[str, str], dict[str, Any], float]] = []

    def __call__(
        self, url: str, headers: dict[str, str], body: dict[str, Any], timeout: float
    ) -> dict[str, Any]:
        self.calls.append((url, headers, body, timeout))
        reply: dict[str, Any] = {"choices": [{"message": {"content": self.content}}]}
        if self.usage is not None:
            reply["usage"] = self.usage
        return reply


@pytest.fixture
def engine_parts(
    monkeypatch: pytest.MonkeyPatch, glossary_file: Path
) -> tuple[Any, FakeLoader, Glossary]:
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-key")
    monkeypatch.setattr(GeminiTranscriber, "_encode_mp3", lambda self, raw, rate: b"mp3")
    settings = SettingsLoader(DEFAULT_CONFIG).load().gemini
    return settings, FakeLoader(10.0), Glossary.from_yaml(glossary_file)


def _reply(*segments: tuple[float, float, str]) -> str:
    return json.dumps({"segments": [{"start": s, "end": e, "text": t} for s, e, t in segments]})


def test_spread_words_shares_the_span_by_length() -> None:
    words = spread_words("ab abcd ab", 1.0, 2.0)
    assert [word.text for word in words] == ["ab", "abcd", "ab"]
    assert words[0].text == "ab"
    assert words[0].start == pytest.approx(1.0)
    assert words[0].end == pytest.approx(1.25)
    assert words[1].start == pytest.approx(1.25)
    assert words[1].end == pytest.approx(1.75)
    assert words[2].end == pytest.approx(2.0)


def test_transcribe_builds_segments_and_sends_audio_and_schema(engine_parts: Any) -> None:
    settings, loader, glossary = engine_parts
    post = FakePost(_reply((4.0, 5.0, "سلام دنیا"), (0.5, 2.0, "اول پاورشل")))
    transcript = GeminiTranscriber(settings, loader, glossary, post).transcribe(Path("take.mov"))

    assert transcript.engine == "gemini"
    assert transcript.model == settings.model
    assert transcript.duration == pytest.approx(10.0)
    # Sorted by start, and the glossary put the English term back in Latin script.
    assert [segment.text for segment in transcript.segments] == ["اول PowerShell", "سلام دنیا"]

    url, headers, body, timeout = post.calls[0]
    assert url == "https://openrouter.ai/api/v1/chat/completions"
    assert headers["Authorization"] == "Bearer test-key"
    assert timeout == settings.timeout_seconds
    assert body["model"] == settings.model
    parts = body["messages"][0]["content"]
    assert "10.00 seconds" in parts[0]["text"]
    assert parts[1]["input_audio"] == {"data": "bXAz", "format": "mp3"}
    assert body["response_format"]["json_schema"]["schema"] == gemini.RESPONSE_SCHEMA


def test_spans_are_clamped_to_the_file_and_empty_phrases_dropped(engine_parts: Any) -> None:
    settings, loader, glossary = engine_parts
    post = FakePost(_reply((9.0, 14.0, "آخر"), (3.0, 2.0, "برعکس"), (5.0, 6.0, "  ")))
    transcript = GeminiTranscriber(settings, loader, glossary, post).transcribe(Path("take.mov"))

    assert [(s.start, s.end, s.text) for s in transcript.segments] == [
        (3.0, 3.0, "برعکس"),
        (9.0, 10.0, "آخر"),
    ]


def test_a_fenced_json_reply_is_accepted(engine_parts: Any) -> None:
    settings, loader, glossary = engine_parts
    post = FakePost("```json\n" + _reply((0.0, 1.0, "سلام")) + "\n```")
    transcript = GeminiTranscriber(settings, loader, glossary, post).transcribe(Path("take.mov"))
    assert transcript.segments[0].text == "سلام"


def test_a_reply_that_is_not_the_schema_is_an_error(engine_parts: Any) -> None:
    settings, loader, glossary = engine_parts
    post = FakePost("not json")
    with pytest.raises(ValueError, match="Unexpected reply"):
        GeminiTranscriber(settings, loader, glossary, post).transcribe(Path("take.mov"))


def test_a_file_over_the_limit_is_refused_before_any_call(engine_parts: Any) -> None:
    settings, _, glossary = engine_parts
    post = FakePost(_reply())
    long_loader = FakeLoader(settings.max_audio_s + 1)
    with pytest.raises(ValueError, match="max_audio_s"):
        GeminiTranscriber(settings, long_loader, glossary, post).transcribe(Path("take.mov"))
    assert post.calls == []


def test_the_key_falls_back_to_the_env_file(
    engine_parts: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    settings, loader, glossary = engine_parts
    monkeypatch.delenv("OPENROUTER_API_KEY")
    env_file = tmp_path / ".env"
    env_file.write_text("OTHER=1\nOPENROUTER_API_KEY='from-file'\n", "utf-8")
    post = FakePost(_reply((0.0, 1.0, "سلام")))
    engine = GeminiTranscriber(
        settings.model_copy(update={"env_file": env_file}), loader, glossary, post
    )
    engine.transcribe(Path("take.mov"))
    assert post.calls[0][1]["Authorization"] == "Bearer from-file"


def test_a_missing_key_is_an_error(
    engine_parts: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    settings, loader, glossary = engine_parts
    monkeypatch.delenv("OPENROUTER_API_KEY")
    engine = GeminiTranscriber(
        settings.model_copy(update={"env_file": tmp_path / "missing.env"}),
        loader,
        glossary,
        FakePost(_reply()),
    )
    with pytest.raises(RuntimeError, match="No OpenRouter key"):
        engine.transcribe(Path("take.mov"))


def test_usage_is_reported_on_stderr(engine_parts: Any, capsys: pytest.CaptureFixture[str]) -> None:
    settings, loader, glossary = engine_parts
    usage = {"prompt_tokens": 123, "completion_tokens": 45, "cost": 0.00123}
    post = FakePost(_reply((0.0, 1.0, "سلام")), usage=usage)
    GeminiTranscriber(settings, loader, glossary, post).transcribe(Path("take.mov"))
    expected = f"usage: {settings.model} prompt_tokens=123 completion_tokens=45 cost=0.00123\n"
    assert capsys.readouterr().err == expected


def test_missing_usage_fields_print_na(
    engine_parts: Any, capsys: pytest.CaptureFixture[str]
) -> None:
    settings, loader, glossary = engine_parts
    post = FakePost(_reply((0.0, 1.0, "سلام")))
    GeminiTranscriber(settings, loader, glossary, post).transcribe(Path("take.mov"))
    expected = f"usage: {settings.model} prompt_tokens=n/a completion_tokens=n/a cost=n/a\n"
    assert capsys.readouterr().err == expected
