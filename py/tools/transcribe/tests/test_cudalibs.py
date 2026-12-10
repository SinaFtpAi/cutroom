from __future__ import annotations

from pathlib import Path

from transcribe.cudalibs import CublasPreloader


def _wheel(root: Path) -> Path:
    lib = root / "nvidia" / "cublas" / "lib"
    lib.mkdir(parents=True)
    path = lib / CublasPreloader.SONAME
    path.write_bytes(b"")
    return path


def test_find_returns_the_first_wheel_copy(tmp_path: Path) -> None:
    empty = tmp_path / "empty"
    empty.mkdir()
    path = _wheel(tmp_path / "site")
    assert CublasPreloader([str(empty), str(tmp_path / "site")]).find() == path


def test_load_without_the_wheel_is_false(tmp_path: Path) -> None:
    calls: list[str] = []
    assert not CublasPreloader([str(tmp_path)], loader=calls.append).load()
    assert calls == []


def test_load_opens_the_wheel_copy_by_full_path(tmp_path: Path) -> None:
    path = _wheel(tmp_path)
    calls: list[str] = []
    assert CublasPreloader([str(tmp_path)], loader=calls.append).load()
    assert calls == [str(path)]


def test_load_failure_is_false(tmp_path: Path) -> None:
    _wheel(tmp_path)

    def broken(path: str) -> object:
        raise OSError(path)

    assert not CublasPreloader([str(tmp_path)], loader=broken).load()
