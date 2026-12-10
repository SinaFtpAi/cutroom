"""Cloud transcription: the whole file's audio goes through OpenRouter to a Gemini model.

This engine needs no GPU, no torch and no downloaded weights, so it runs on a plain CPU server.
It does not use the VAD and segment steps of the local pipeline: Gemini reads the whole file in
one call and returns timed phrases. Gemini times phrases well but not single words, so each
phrase's span is shared out over its words by their length. Cut on phrase edges, or run
`system/tools/align` for exact word times.
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from typing import TYPE_CHECKING, Any, Protocol

from pydantic import BaseModel, Field, ValidationError

from transcribe.transcript import Segment, Transcript, Word

if TYPE_CHECKING:
    from pathlib import Path

    from transcribe.config import GeminiSettings
    from transcribe.glossary import Glossary
    from transcribe.pipeline import Loader

# Structured output schema sent with the request, so the reply is one JSON object.
RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "segments": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "start": {"type": "number", "description": "Seconds from the file start."},
                    "end": {"type": "number", "description": "Seconds from the file start."},
                    "text": {"type": "string"},
                },
                "required": ["start", "end", "text"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["segments"],
    "additionalProperties": False,
}

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$")


class Post(Protocol):
    """Sends one JSON request and returns the parsed JSON reply."""

    def __call__(
        self, url: str, headers: dict[str, str], body: dict[str, Any], timeout: float
    ) -> dict[str, Any]:
        """Posts `body` to `url` with `headers`, waiting at most `timeout` seconds."""
        ...


class _Phrase(BaseModel):
    """One timed phrase as the model returns it."""

    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str


class _Reply(BaseModel):
    """The whole structured reply."""

    segments: list[_Phrase]


def post_json(
    url: str, headers: dict[str, str], body: dict[str, Any], timeout: float
) -> dict[str, Any]:
    """Posts JSON with the standard library, so the engine adds no HTTP dependency.

    Args:
        url: The endpoint.
        headers: Request headers, including the bearer key.
        body: The JSON body.
        timeout: Seconds to wait for the whole reply.

    Returns:
        The parsed JSON reply.

    Raises:
        RuntimeError: When OpenRouter answers with an HTTP error; the message holds its body,
            never the key.
    """
    request = urllib.request.Request(  # noqa: S310 the URL comes from the config file, always https
        url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST"
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310
            data: dict[str, Any] = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")[:500]
        msg = f"OpenRouter returned HTTP {error.code}: {detail}"
        raise RuntimeError(msg) from error
    return data


class GeminiTranscriber:
    """Transcribes a whole file with one OpenRouter call and returns a timed transcript."""

    name = "gemini"

    def __init__(
        self,
        settings: GeminiSettings,
        loader: Loader,
        glossary: Glossary,
        post: Post = post_json,
    ) -> None:
        """Keeps the settings and collaborators; `post` is swapped out in tests."""
        self._settings = settings
        self._loader = loader
        self._glossary = glossary
        self._post = post

    @property
    def model(self) -> str:
        """The OpenRouter model id written into the transcript."""
        return self._settings.model

    def transcribe(self, path: Path) -> Transcript:
        """Sends the file's audio to the model and builds the transcript.

        Args:
            path: Any audio or video file FFmpeg reads.

        Returns:
            The transcript, with phrase times from the model and word times shared out.

        Raises:
            ValueError: When the file is longer than `max_audio_s` or the reply is not the
                expected JSON.
        """
        # Decode once: the samples give the duration and feed the compressed upload.
        samples = self._loader.load(path)
        duration = len(samples) / self._loader.sample_rate
        if duration > self._settings.max_audio_s:
            msg = (
                f"{path.name} is {duration:.0f} s long; the gemini engine takes at most "
                f"{self._settings.max_audio_s:.0f} s (max_audio_s). Split it first."
            )
            raise ValueError(msg)
        audio = self._encode_mp3(samples.tobytes(), self._loader.sample_rate)
        reply = self._post(
            f"{self._settings.base_url.rstrip('/')}/chat/completions",
            self._headers(),
            self._body(audio, duration),
            self._settings.timeout_seconds,
        )
        phrases = self._parse(reply)
        self._report_usage(reply)
        return Transcript(
            source=path.name,
            engine=self.name,
            model=self.model,
            duration=duration,
            segments=tuple(self._segments(phrases, duration)),
        )

    def _encode_mp3(self, raw_f32: bytes, sample_rate: int) -> bytes:
        """Compresses mono float samples to MP3; raw input carries no GPS or other metadata."""
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg is None:
            msg = "FFmpeg was not found on PATH. Install it first (see README)."
            raise RuntimeError(msg)
        command = [
            ffmpeg, "-nostdin", "-loglevel", "error",
            "-f", "f32le", "-ar", str(sample_rate), "-ac", "1", "-i", "-",
            "-c:a", "libmp3lame", "-b:a", self._settings.audio_bitrate, "-f", "mp3", "-",
        ]  # fmt: skip
        # Fixed argument list with a resolved FFmpeg path; no shell is involved.
        result = subprocess.run(command, input=raw_f32, capture_output=True, check=True)  # noqa: S603
        return result.stdout

    def _headers(self) -> dict[str, str]:
        """Builds the request headers; the key only ever goes in Authorization."""
        return {
            "Authorization": f"Bearer {self._api_key()}",
            "Content-Type": "application/json",
            "HTTP-Referer": self._settings.app_url,
            "X-Title": self._settings.app_title,
        }

    def _api_key(self) -> str:
        """Reads the key from the environment, else from the shared openrouter tool's .env."""
        name = self._settings.api_key_env
        key = os.environ.get(name, "").strip()
        env_file = self._settings.env_file
        if not key and env_file.is_file():
            for line in env_file.read_text("utf-8").splitlines():
                left, sep, right = line.partition("=")
                if sep and left.strip() == name:
                    key = right.strip().strip("\"'")
        if not key:
            msg = f"No OpenRouter key: set {name} or put it in {env_file}."
            raise RuntimeError(msg)
        return key

    def _body(self, audio: bytes, duration: float) -> dict[str, Any]:
        """Builds the chat request: the prompt, the audio and the JSON schema."""
        prompt = self._settings.prompt.format(duration=f"{duration:.2f}")
        return {
            "model": self._settings.model,
            "temperature": 0,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {
                            "type": "input_audio",
                            "input_audio": {
                                "data": base64.b64encode(audio).decode("ascii"),
                                "format": "mp3",
                            },
                        },
                    ],
                },
            ],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "transcript", "strict": True, "schema": RESPONSE_SCHEMA},
            },
        }

    @staticmethod
    def _parse(reply: dict[str, Any]) -> list[_Phrase]:
        """Reads the phrases out of the chat reply, tolerating a fenced JSON block."""
        try:
            content = reply["choices"][0]["message"]["content"]
            data = json.loads(_FENCE.sub("", content.strip()))
            return _Reply.model_validate(data).segments
        except (KeyError, IndexError, TypeError, json.JSONDecodeError, ValidationError) as error:
            msg = f"Unexpected reply from the model: {str(reply)[:500]}"
            raise ValueError(msg) from error

    def _report_usage(self, reply: dict[str, Any]) -> None:
        """Writes one usage line to stderr from the reply's usage object.

        The usage object holds token counts and cost only, never the key, so the
        line is safe for logs and for comparing model prices in a bake-off.

        Args:
            reply: The parsed JSON reply from OpenRouter.
        """
        usage = reply.get("usage")
        if not isinstance(usage, dict):
            usage = {}
        # Providers do not all report cost; a missing or zero cost prints n/a.
        cost = usage.get("cost") or "n/a"
        sys.stderr.write(
            f"usage: {self.model} prompt_tokens={usage.get('prompt_tokens', 'n/a')} "
            f"completion_tokens={usage.get('completion_tokens', 'n/a')} cost={cost}\n"
        )

    def _segments(self, phrases: list[_Phrase], duration: float) -> list[Segment]:
        """Orders and clamps the phrases to the file, then times and cleans their words."""
        segments = []
        for phrase in sorted(phrases, key=lambda item: item.start):
            # The model can overshoot the end or swap the edges; keep every span inside the file.
            start = min(phrase.start, duration)
            end = min(max(phrase.end, start), duration)
            words = self._glossary.apply(spread_words(phrase.text, start, end))
            if words:
                segments.append(Segment(start=start, end=end, words=words))
        return segments


def spread_words(text: str, start: float, end: float) -> tuple[Word, ...]:
    """Shares a phrase's span out over its words in proportion to their length.

    Args:
        text: The phrase, words separated by spaces.
        start: Phrase start in seconds.
        end: Phrase end in seconds.

    Returns:
        One word per token with estimated times that tile the phrase span.
    """
    tokens = text.split()
    total = sum(len(token) for token in tokens)
    words = []
    cursor = start
    for token in tokens:
        width = (end - start) * len(token) / total
        words.append(Word(token, cursor, cursor + width))
        cursor += width
    return tuple(words)
