"""A CTranslate2 copy of a Hugging Face Whisper checkpoint, converted once and cached.

The upstream Taraneh code converts with ``copy_files=["tokenizer.json", ...]``, but the
Taraneh-WLarge repository ships the slow tokenizer files (``vocab.json``, ``merges.txt``)
and no ``tokenizer.json``, so that conversion always fails and decoding falls back to the
slower Transformers path. Here the weights are converted without copying files, and the
processor (feature extractor and fast tokenizer) is saved next to them, which writes
``tokenizer.json``. The folder is then a complete checkpoint the upstream code accepts.
"""

# The ML libraries ship without stubs (see the mypy overrides in
# pyproject.toml); this line keeps the workspace-root mypy run in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import contextlib
import hashlib
import json
import shutil
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from pathlib import Path


class Converter(Protocol):
    """Writes a CTranslate2 model and its processor files into a folder."""

    def __call__(self, checkpoint: str, out_dir: Path, quantization: str) -> None:
        """Converts ``checkpoint`` into ``out_dir``."""
        ...


class TransformersWhisperConverter:
    """The real converter: CTranslate2's converter plus the saved Whisper processor."""

    def __call__(self, checkpoint: str, out_dir: Path, quantization: str) -> None:
        """Converts the weights, then saves the processor with a fast tokenizer."""
        from ctranslate2.converters import TransformersConverter  # noqa: PLC0415 optional
        from transformers import WhisperProcessor  # noqa: PLC0415 heavy import

        converter = TransformersConverter(checkpoint, load_as_float16=True)
        converter.convert(str(out_dir), quantization=quantization, force=True)
        processor = WhisperProcessor.from_pretrained(checkpoint)
        processor.save_pretrained(str(out_dir))
        # Newer Transformers fold the feature extractor into processor_config.json; the
        # separate file keeps the folder readable by older loaders and faster-whisper.
        processor.feature_extractor.save_pretrained(str(out_dir))


class Ct2Checkpoint:
    """Finds or makes the converted copy of one checkpoint under the cache folder."""

    REQUIRED = ("model.bin", "tokenizer.json", "preprocessor_config.json")

    def __init__(
        self,
        checkpoint: str,
        cache_dir: Path,
        quantization: str,
        converter: Converter | None = None,
    ) -> None:
        """Takes the Hugging Face id, the cache root and the stored weight precision."""
        self._checkpoint = checkpoint
        self._quantization = quantization
        self._converter = converter
        safe = checkpoint.replace("/", "--")
        self.path = cache_dir / "ct2" / f"{safe}-{quantization}"

    def is_complete(self) -> bool:
        """True when every file the decoder needs is in the folder."""
        return all((self.path / name).is_file() for name in self.REQUIRED)

    def ensure(self) -> Path | None:
        """Returns the converted folder, converting first if needed; None if that fails."""
        if self.is_complete():
            return self.path
        converter = self._converter or self._default_converter()
        if converter is None:
            return None
        partial = self.path.with_name(self.path.name + ".partial")
        shutil.rmtree(partial, ignore_errors=True)
        partial.parent.mkdir(parents=True, exist_ok=True)
        self._say(f"Converting {self._checkpoint} to CTranslate2 (one time) -> {self.path}")
        try:
            converter(self._checkpoint, partial, self._quantization)
        except Exception as exc:  # noqa: BLE001 any failure means: decode without CTranslate2
            self._say(f"CTranslate2 conversion failed ({exc}); using Transformers.")
            shutil.rmtree(partial, ignore_errors=True)
            return None
        shutil.rmtree(self.path, ignore_errors=True)
        partial.rename(self.path)
        return self.path if self.is_complete() else None

    @staticmethod
    def _say(message: str) -> None:
        print(message, file=sys.stderr)  # noqa: T201 progress note for a one time step

    @staticmethod
    def _default_converter() -> Converter | None:
        try:
            import ctranslate2  # noqa: F401, PLC0415 only checks that the extra is installed
        except ImportError:
            return None
        return TransformersWhisperConverter()


def sha256_file(path: Path) -> str:
    """Returns the hex sha256 of one file, read in chunks.

    The converted ``model.bin`` is gigabytes, so it is hashed as a
    stream instead of being loaded into memory.

    Args:
        path: File to hash.

    Returns:
        The 64-character lowercase hex digest.
    """
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


@dataclass(frozen=True)
class ConversionRecord:
    """What one conversion produced, ready to record in ``scripts/models.json``.

    Attributes:
        engine_id: Engine name the converted folder serves, such as
            ``taraneh-ct2-int8``.
        checkpoint: Hugging Face checkpoint id that was converted.
        quantization: CTranslate2 quantization used, such as ``int8``.
        model_dir: Folder holding the converted checkpoint in the cache.
        sha256: Hex sha256 of the folder's ``model.bin`` weights file.
        files: Decoder-required files present in the folder.
        node: Node kind the engine belongs to, when known.
        licence: Licence of the checkpoint weights, when known.
        runtime: Runtime that loads the converted folder.
    """

    engine_id: str
    checkpoint: str
    quantization: str
    model_dir: Path
    sha256: str
    files: tuple[str, ...]
    node: str = ""
    licence: str = ""
    runtime: str = "ctranslate2"

    def to_dict(self) -> dict[str, object]:
        """Returns the ``scripts/models.json`` entry shape for this record.

        Returns:
            A JSON-ready dict keyed by the entry field names; the
            optional node and licence keys appear only when set.
        """
        entry: dict[str, object] = {
            "id": self.engine_id,
            "source": self.checkpoint,
            "quantization": self.quantization,
            "runtime": self.runtime,
            "file": "model.bin",
            "sha256": self.sha256,
            "files": list(self.files),
        }
        if self.node:
            entry["node"] = self.node
        if self.licence:
            entry["licence"] = self.licence
        return entry


def convert_checkpoint(
    checkpoint: str,
    cache_dir: Path,
    quantization: str,
    *,
    engine_id: str,
    converter: Converter | None = None,
) -> ConversionRecord:
    """Converts one checkpoint once and records the weights hash.

    Reuses `Ct2Checkpoint.ensure`: an already-converted folder is
    kept, a missing one is converted into a partial folder and renamed,
    tokenizer and preprocessor files included. Unlike the engine's
    lazy path, a failed conversion here raises: the convert operation
    exists to make the folder, so falling back would hide the failure
    and record nothing.

    Args:
        checkpoint: Hugging Face checkpoint id to convert.
        cache_dir: Cache root holding the ``ct2`` subfolder.
        quantization: CTranslate2 quantization, such as ``int8``.
        engine_id: Engine name the converted folder will serve.
        converter: Converter override for tests; the real CTranslate2
            converter by default.

    Returns:
        The conversion record, with the sha256 of ``model.bin``.

    Raises:
        RuntimeError: When the conversion fails or CTranslate2 is absent.
    """
    checkpoint_dir = Ct2Checkpoint(checkpoint, cache_dir, quantization, converter)
    model_dir = checkpoint_dir.ensure()
    if model_dir is None:
        msg = f"CTranslate2 conversion failed for {checkpoint} ({quantization})."
        raise RuntimeError(msg)
    files = tuple(name for name in Ct2Checkpoint.REQUIRED if (model_dir / name).is_file())
    return ConversionRecord(
        engine_id=engine_id,
        checkpoint=checkpoint,
        quantization=quantization,
        model_dir=model_dir,
        sha256=sha256_file(model_dir / "model.bin"),
        files=files,
    )


PRINT_WIDTH = 100
"""Line width of the repo's Prettier config; the record file must pass `prettier --check`."""


def _render_json(value: object, indent: int, column: int) -> str:
    """Renders one JSON value the way Prettier does at this indentation.

    ``json.dumps`` always breaks arrays, so the emitted file failed the
    repo's Prettier gate. Prettier keeps an array on one line when it
    fits the print width and breaks it otherwise; this mimics that for
    the string arrays and object lists a models record holds.

    Args:
        value: JSON-ready value: mapping, list, string, number, boolean
            or None.
        indent: Spaces each line of this value's own contents starts
            with when it breaks over several lines.
        column: Characters already on the line before this value starts,
            which decides whether the value still fits on one line.

    Returns:
        The value's text, without a trailing newline.
    """
    if isinstance(value, Mapping):
        if not value:
            return "{}"
        items: list[str] = []
        for key, item in value.items():
            name = json.dumps(str(key), ensure_ascii=False)
            # The child starts after `"key": `, which decides whether a
            # nested array still fits on the line.
            child = _render_json(item, indent + 2, indent + 2 + len(name) + 2)
            items.append(f"{' ' * (indent + 2)}{name}: {child}")
        return "{\n" + ",\n".join(items) + f"\n{' ' * indent}}}"
    if isinstance(value, list):
        if not value:
            return "[]"
        inline = "[" + ", ".join(_render_json(item, 0, 0) for item in value) + "]"
        if "\n" not in inline and column + len(inline) <= PRINT_WIDTH:
            return inline
        items = [
            f"{' ' * (indent + 2)}{_render_json(item, indent + 2, indent + 2)}" for item in value
        ]
        return "[\n" + ",\n".join(items) + f"\n{' ' * indent}]"
    return json.dumps(value, ensure_ascii=False)


def merge_model_record(path: Path, entry: Mapping[str, object]) -> None:
    """Inserts or replaces one entry in a ``models.json`` document.

    The document shape is ``{"models": [...]}`` sorted by entry id, so
    reconverting a model updates its hash in place instead of piling
    up stale entries. Other top-level keys are preserved.

    Args:
        path: The ``models.json`` file to create or update.
        entry: One model entry; its ``id`` key decides replacement.
    """
    document: dict[str, object] = {}
    if path.is_file():
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            document = loaded
    entries = document.get("models")
    kept: list[Mapping[str, object]] = (
        [item for item in entries if isinstance(item, Mapping)] if isinstance(entries, list) else []
    )
    kept = [item for item in kept if item.get("id") != entry.get("id")]
    kept.append(entry)
    kept.sort(key=lambda item: str(item.get("id", "")))
    document["models"] = kept
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_render_json(document, 0, 0) + "\n", encoding="utf-8")


def find_models_json(start: Path) -> Path | None:
    """Finds the repo's ``scripts/models.json`` by walking up from ``start``.

    A folder counts as a repo root when it holds both ``scripts/`` and
    ``packages/``; that pair keeps the walk from stopping at this
    tool's own folder or at an unrelated ancestor.

    Args:
        start: Folder to start walking up from.

    Returns:
        The ``scripts/models.json`` path under the first repo root
        found, or None when no ancestor is a repo root.
    """
    for parent in [start, *start.parents]:
        if (parent / "scripts").is_dir() and (parent / "packages").is_dir():
            return parent / "scripts" / "models.json"
    return None


VERIFIED_SHA256_SIDECAR = ".verified-sha256"
"""File beside ``model.bin`` caching its last computed sha256.

The cache is keyed on the file's size and modification time (in
nanoseconds): a multi-GB ``model.bin`` is hashed once, and any rewrite
that changes either key forces a fresh hash on the next run.
"""


class CheckpointHashMismatchError(RuntimeError):
    """A converted ``model.bin`` does not match the sha256 recorded for it."""


def recorded_sha256(models_json: Path | None, engine_id: str) -> str | None:
    """Returns the ``model.bin`` sha256 recorded for one engine, if any.

    Args:
        models_json: The repo's ``scripts/models.json``, or None when
            no repo root was found.
        engine_id: Entry id to look up, such as ``taraneh-ct2-int8``.

    Returns:
        The lower case hex digest, or None when the file, the entry or
        its ``sha256`` key is absent, or when the entry records a file
        other than ``model.bin``.

    Raises:
        CheckpointHashMismatchError: When ``models.json`` exists but is
            not valid JSON: an unreadable record must not silently turn
            verification off.
    """
    if models_json is None or not models_json.is_file():
        return None
    try:
        document = json.loads(models_json.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        msg = f"{models_json} cannot be read as JSON: {error}"
        raise CheckpointHashMismatchError(msg) from error
    entries = document.get("models") if isinstance(document, dict) else None
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict) or entry.get("id") != engine_id:
            continue
        digest = entry.get("sha256")
        if entry.get("file", "model.bin") != "model.bin" or not isinstance(digest, str):
            return None
        return digest.lower()
    return None


def cached_sha256(path: Path) -> str:
    """Returns the sha256 of ``path``, reusing the sidecar when it still applies.

    The sidecar (``.verified-sha256`` beside the file) holds the size,
    the modification time in nanoseconds and the digest of the last
    hash. When both keys still match the file, the stored digest is
    returned without reading the file; otherwise the file is hashed and
    the sidecar rewritten. A missing or broken sidecar just means a
    fresh hash.

    Args:
        path: File to hash, typically a converted ``model.bin``.

    Returns:
        The 64-character lowercase hex digest.
    """
    sidecar = path.with_name(VERIFIED_SHA256_SIDECAR)
    stat = path.stat()
    try:
        cached = json.loads(sidecar.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cached = None
    if (
        isinstance(cached, dict)
        and cached.get("file") == path.name
        and cached.get("size") == stat.st_size
        and cached.get("mtime_ns") == stat.st_mtime_ns
        and isinstance(cached.get("sha256"), str)
    ):
        return str(cached["sha256"])
    digest = sha256_file(path)
    record = {
        "file": path.name,
        "size": stat.st_size,
        "mtime_ns": stat.st_mtime_ns,
        "sha256": digest,
    }
    # A read-only cache folder only costs a re-hash next run.
    with contextlib.suppress(OSError):
        sidecar.write_text(json.dumps(record) + "\n", encoding="utf-8")
    return digest


def verify_model_sha256(model_dir: Path, expected: str | None) -> None:
    """Checks ``model_dir/model.bin`` against its recorded sha256.

    Args:
        model_dir: Converted checkpoint folder.
        expected: Recorded hex digest, or None when nothing is recorded
            (verification is then skipped).

    Raises:
        CheckpointHashMismatchError: When ``model.bin`` is missing or
            its digest differs from ``expected``.
    """
    if expected is None:
        return
    model_bin = model_dir / "model.bin"
    if not model_bin.is_file():
        msg = f"{model_bin} is missing"
        raise CheckpointHashMismatchError(msg)
    actual = cached_sha256(model_bin)
    if actual != expected.lower():
        msg = f"{model_bin} has sha256 {actual}, but {expected.lower()} is recorded"
        raise CheckpointHashMismatchError(msg)
