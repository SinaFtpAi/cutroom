from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

from transcribe.ct2model import Ct2Checkpoint

if TYPE_CHECKING:
    import pytest


class FakeConverter:
    def __init__(self, files: tuple[str, ...] = Ct2Checkpoint.REQUIRED) -> None:
        self.files = files
        self.calls: list[tuple[str, Path, str]] = []

    def __call__(self, checkpoint: str, out_dir: Path, quantization: str) -> None:
        self.calls.append((checkpoint, out_dir, quantization))
        out_dir.mkdir(parents=True, exist_ok=True)
        for name in self.files:
            (out_dir / name).write_text("x")


class BrokenConverter:
    def __call__(self, checkpoint: str, out_dir: Path, quantization: str) -> None:
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "model.bin").write_text("half")
        msg = "out of memory"
        raise RuntimeError(msg)


def test_path_is_per_checkpoint_and_precision(tmp_path: Path) -> None:
    ckpt = Ct2Checkpoint("org/Model", tmp_path, "float16")
    assert ckpt.path == tmp_path / "ct2" / "org--Model-float16"


def test_converts_once_then_reuses(tmp_path: Path) -> None:
    converter = FakeConverter()
    ckpt = Ct2Checkpoint("org/Model", tmp_path, "float16", converter)
    assert ckpt.ensure() == ckpt.path
    assert ckpt.ensure() == ckpt.path
    assert len(converter.calls) == 1
    assert converter.calls[0][0] == "org/Model"
    assert converter.calls[0][2] == "float16"
    assert not ckpt.path.with_name(ckpt.path.name + ".partial").exists()


def test_incomplete_folder_is_converted_again(tmp_path: Path) -> None:
    ckpt = Ct2Checkpoint("org/Model", tmp_path, "float16", FakeConverter())
    ckpt.path.mkdir(parents=True)
    (ckpt.path / "model.bin").write_text("old")  # the old failure left no tokenizer.json
    assert ckpt.ensure() == ckpt.path
    assert (ckpt.path / "tokenizer.json").is_file()


def test_failed_conversion_returns_none_and_cleans_up(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ckpt = Ct2Checkpoint("org/Model", tmp_path, "float16", BrokenConverter())
    assert ckpt.ensure() is None
    assert not ckpt.path.exists()
    assert not ckpt.path.with_name(ckpt.path.name + ".partial").exists()
    assert "out of memory" in capsys.readouterr().err


def test_output_missing_files_returns_none(tmp_path: Path) -> None:
    ckpt = Ct2Checkpoint("org/Model", tmp_path, "float16", FakeConverter(("model.bin",)))
    assert ckpt.ensure() is None


def test_without_ctranslate2_there_is_no_conversion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import builtins

    real_import = builtins.__import__

    def no_ct2(name: str, *args: object, **kwargs: object) -> object:
        if name == "ctranslate2":
            raise ImportError(name)
        return real_import(name, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(builtins, "__import__", no_ct2)
    assert Ct2Checkpoint("org/Model", tmp_path, "float16").ensure() is None
