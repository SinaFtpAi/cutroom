"""The align bridge operation: one request in, ``words.json`` out.

This module is the Cutroom adapter for the align tool (architecture
section 6, task P2.08). Run as ``python -m align.cutroom_node align``, it
reads one bridge request on stdin, forced-aligns the ``transcript``
input's words against the ``audio`` input with the wav2vec2 model from
``config/align.yaml``, writes ``words.json`` into ``tmp_dir``, moves it
into ``out_dir``, and answers with the single JSON response.

Each word in `words.json` carries its aligned `start`/`end`, the model's
`confidence` (the aligner's `score`, null when the word was not placed),
its `aligned` flag, a `zero_length` flag (`end` not after `start`) and an
`unsupported_segment` flag for words whose segment the audio did not
support. A word that starts over 0.3 s after the voice envelope onset
following a long pause also earns a `CR-W5101` warning (see
:mod:`align.envelope`).

Heavy imports stay inside the handler: importing this module (which
``python -m cutroom_py.schema align`` does on machines that may have no
ML stack at all) loads only pydantic, the bridge protocol and the
envelope check, never torch or transformers.
"""

# cutroom_py ships no py.typed marker (pyproject.toml points mypy at its
# source for the in-tool run); this line keeps the workspace-root run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Final, Literal

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from pydantic import BaseModel, ConfigDict, Field

from align.envelope import check_word_onsets_in_file

if TYPE_CHECKING:
    from collections.abc import Sequence

    from align.config import Settings
    from align.contracts import AlignmentBackend
    from align.transcript import TranscriptFile, WordEntry

__all__ = [
    "TOOL_VERSION",
    "AlignRequest",
    "AlignResponse",
    "align_handler",
    "build_words_document",
    "main",
]

TOOL_VERSION: Final = "0.1.0"
"""Align tool version reported in every bridge response."""

_MISSING_INPUT_CODE: Final = "CR-E5102"
"""Finding code for a request without the declared ``audio`` or ``transcript`` input."""

_GPU_UNAVAILABLE_CODE: Final = "CR-E5103"
"""Finding code for a ``cuda`` request on a machine with no GPU."""

_GPU_FALLBACK_CODE: Final = "CR-W5103"
"""Warning code for a ``cuda`` request that fell back to the CPU."""


class AlignRequest(BaseModel):
    """Params for the align operation.

    Attributes:
        device: ``auto`` uses the CPU, the registry default device
            (CPU-first, P8.05; the bench of P8.02 may refine it later),
            ``cuda`` requires a GPU and ``cpu`` forces the CPU.
            Defaults to ``auto``.
        allow_cpu_fallback: When a ``cuda`` request finds no GPU, run on
            the CPU instead of failing. Serialized on the wire as
            ``allowCpuFallback``. Defaults to True.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    allow_cpu_fallback: bool = Field(default=True, alias="allowCpuFallback")


class AlignResponse(BaseModel):
    """Result of the align operation.

    Attributes:
        outputs: File path under the key ``words``; the finished
            ``words.json`` inside the request's ``out_dir``. Empty when
            the operation failed before aligning.
        findings: Findings the operation produced, for example the
            ``CR-W5101`` warnings for words placed late after a long
            pause and the warning when a ``cuda`` request fell back.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _gpu_available() -> bool:
    """Report whether torch sees a CUDA GPU, importing torch only here.

    Returns:
        True when at least one CUDA device is usable, False when torch is
        missing or no GPU answers.
    """
    try:
        import torch  # noqa: PLC0415 heavy import stays lazy, see module docstring
    except (ImportError, OSError, RuntimeError):
        return False
    return bool(torch.cuda.is_available())


def _error_finding(code: str, message: str, hint: str, data: dict[str, object]) -> Finding:
    """Build one error finding for a request the handler refuses.

    Args:
        code: Registry code (``CR-E51xx`` until Lane A registers the
            align codes).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.
        data: Machine-readable details attached to the finding.

    Returns:
        The error finding.
    """
    return Finding(
        code=code,
        severity=Severity.ERROR,
        message=message,
        hint=hint,
        data=data,
    )


def _effective_device(params: AlignRequest, findings: list[Finding]) -> tuple[str, Finding | None]:
    """Resolve the device the alignment model should run with.

    ``auto`` is the CPU: the engine registry's default device is the CPU
    (CPU-first, P8.01/P8.05), and until the bench of P8.02 reports a
    passing result for this host that default stands, GPU or not. A
    ``cuda`` request with no GPU either falls back to the CPU with a
    warning (when the caller allowed it) or stops the run with an error,
    so a preset never silently runs somewhere else than it asked.

    Args:
        params: Validated align params.
        findings: Findings collected so far; the fallback warning is
            appended here.

    Returns:
        The device to configure and, when the run must stop, the error
        finding (``None`` to continue).
    """
    if params.device in {"cpu", "auto"}:
        return "cpu", None
    if _gpu_available():
        return "cuda", None
    if not params.allow_cpu_fallback:
        return params.device, _error_finding(
            _GPU_UNAVAILABLE_CODE,
            "CUDA was requested but no GPU is available on this machine.",
            "Run with device auto or cpu, or allow the CPU fallback.",
            {"reason": "gpu-unavailable", "device": params.device},
        )
    findings.append(
        Finding(
            code=_GPU_FALLBACK_CODE,
            severity=Severity.WARNING,
            message="CUDA was requested but no GPU is available; running on the CPU instead.",
            hint="This run will be slower; use device cpu to make the choice explicit.",
            data={"reason": "gpu-unavailable-fallback", "device": params.device},
        )
    )
    return "cpu", None


def _make_backend(settings: Settings) -> AlignmentBackend:
    """Builds the real alignment backend for `settings` (the lazy ML boundary).

    Args:
        settings: Tool settings with the model name and resolved device.

    Returns:
        The loaded wav2vec2 backend.
    """
    from align.backend import Wav2VecBackend  # noqa: PLC0415

    return Wav2VecBackend(settings)


def _word_document(word: WordEntry, *, unsupported_segment: bool) -> dict[str, object]:
    """Builds one `words.json` word entry from an aligned word.

    Args:
        word: The aligned word (its `score` becomes `confidence`).
        unsupported_segment: Whether the word's segment was unsupported.

    Returns:
        The JSON-ready word entry with its flags.
    """
    return {
        "text": word.text,
        "start": word.start,
        "end": word.end,
        "confidence": word.score,
        "aligned": bool(word.aligned),
        "zero_length": word.end <= word.start,
        "unsupported_segment": unsupported_segment,
    }


def build_words_document(
    transcript: TranscriptFile, unsupported_segments: Sequence[bool]
) -> dict[str, object]:
    """Builds the `words.json` document for one aligned transcript.

    The document keeps the transcript shape (metadata, segments with
    their words, and the flat word list rebuilt from the segments) so
    downstream readers of either shape keep working; each word gains
    `confidence`, `zero_length` and `unsupported_segment` next to its
    aligned times.

    Args:
        transcript: The aligned transcript.
        unsupported_segments: One flag per segment, in order.

    Returns:
        The JSON-ready document.
    """
    segments: list[dict[str, object]] = []
    flat_words: list[dict[str, object]] = []
    for index, segment in enumerate(transcript.segments):
        unsupported = unsupported_segments[index] if index < len(unsupported_segments) else False
        words = [_word_document(word, unsupported_segment=unsupported) for word in segment.words]
        flat_words.extend(words)
        segments.append(
            {
                "start": segment.start,
                "end": segment.end,
                "text": segment.text,
                "words": words,
            }
        )
    return {
        "source": transcript.source,
        "engine": transcript.engine,
        "model": transcript.model,
        "duration": transcript.duration,
        "segments": segments,
        "words": flat_words,
    }


def _missing_input_finding(input_name: str) -> AlignResponse:
    """Builds the refusal response for a request without one declared input."""
    return AlignResponse(
        outputs={},
        findings=[
            _error_finding(
                _MISSING_INPUT_CODE,
                f"The align operation has no {input_name} input.",
                f"Connect an asset to the {input_name} input of the align node.",
                {"reason": "missing-input", "input": input_name},
            )
        ],
    )


@node("align", AlignRequest, AlignResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def align_handler(params: AlignRequest, request: BridgeRequest) -> AlignResponse:
    """Align the ``transcript`` input's words against ``audio`` and write ``words.json``.

    The document is written to ``tmp_dir`` first and moved at the end, so
    a killed run never leaves a half-written file in ``out_dir``
    (architecture section 6). After alignment, every word is checked
    against the voice envelope of the same audio; late words after long
    pauses come back as `CR-W5101` warnings alongside the output.

    This handler runs past 50 lines on purpose: one bridge dispatch must
    validate its inputs, resolve the device, import the model stack
    lazily, align, envelope-check and atomically move the output, and
    splitting those steps would scatter the tmp-to-out atomicity (and
    the findings list threading through them) across helpers.

    Args:
        params: Validated align params.
        request: The full bridge request, for its inputs and folders.

    Returns:
        A response whose ``words`` output is the finished file, or an
        error finding (and no outputs) for a missing input or a refused
        ``cuda`` request.
    """
    log_stderr("info", "Align operation running.", operation="align", device=params.device)
    audio = request.inputs.get("audio")
    if audio is None:
        return _missing_input_finding("audio")
    transcript_path = request.inputs.get("transcript")
    if transcript_path is None:
        return _missing_input_finding("transcript")
    findings: list[Finding] = []
    device, device_error = _effective_device(params, findings)
    if device_error is not None:
        return AlignResponse(outputs={}, findings=[device_error])

    # Lazy imports: loading the aligner and backend pulls the model stack,
    # which schema generation must never trigger.
    from align.aligner import TranscriptAligner  # noqa: PLC0415
    from align.config import RuntimeSettings, SettingsLoader  # noqa: PLC0415
    from align.transcript import TranscriptStore  # noqa: PLC0415
    from align.vocabulary import Vocabulary  # noqa: PLC0415

    settings = (
        SettingsLoader().load().model_copy(update={"runtime": RuntimeSettings(device=device)})
    )
    store = TranscriptStore()
    transcript = store.read(Path(transcript_path))
    backend = _make_backend(settings)
    audio_seconds = backend.load_audio(Path(audio))
    vocabulary = Vocabulary(
        backend.dictionary(),
        ignored=frozenset(settings.alignment.ignored_characters),
        stripped=frozenset(settings.alignment.strip_characters),
    )
    result = TranscriptAligner(settings.alignment, vocabulary, backend).align(
        transcript, audio_seconds
    )
    counts = result.counts
    log_stderr(
        "info",
        "Align operation finished.",
        operation="align",
        words=counts.words,
        aligned=counts.aligned,
        unsupported=counts.unsupported,
    )
    # Windowed envelope check (P8.05 fix round): decodes only a short
    # window ending at each word, never the whole take, so a transcript
    # holding only the chosen takes stays window-only end to end.
    findings.extend(check_word_onsets_in_file(result.transcript.words, Path(audio)))

    document = build_words_document(result.transcript, result.unsupported_segments)
    tmp_path = Path(request.tmp_dir) / "words.json"
    out_path = Path(request.out_dir) / "words.json"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(
        json.dumps(document, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    shutil.move(str(tmp_path), str(out_path))
    return AlignResponse(outputs={"words": str(out_path)}, findings=findings)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m align.cutroom_node <operation>``.

    Args:
        argv: Arguments without the program name. Defaults to
            ``sys.argv[1:]``.

    Returns:
        The dispatch exit code (0, 1 or 2), or 2 when the invocation
        does not name exactly one operation.
    """
    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 1:
        log_stderr("error", "Expected exactly one operation argument.")
        return 2
    return int(run(arguments[0]))


if __name__ == "__main__":
    raise SystemExit(main())
