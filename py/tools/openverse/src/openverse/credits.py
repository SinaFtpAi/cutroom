"""The credits file: one attribution line per downloaded file, written once."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path

    from openverse.client import AudioHit

FIELD_SEPARATOR = " | "


class CreditsFile:
    """Appends ``filename | attribution | source`` lines to a text file."""

    def __init__(self, path: Path) -> None:
        """Remember the credits file path. The file is created on the first write.

        Args:
            path: Credits file to append to.
        """
        self._path = path

    @property
    def path(self) -> Path:
        """Where the credits are written."""
        return self._path

    def add(self, filename: str, hit: AudioHit) -> bool:
        """Append the credit for ``filename``. Returns False when the file already credits it.

        Args:
            filename: Downloaded file name the credit belongs to.
            hit: Recording the credit describes.

        Returns:
            True when a line was appended.
        """
        prefix = f"{filename}{FIELD_SEPARATOR}"
        if any(line.startswith(prefix) for line in self._lines()):
            return False
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with self._path.open("a", encoding="utf-8") as handle:
            handle.write(self.line_for(filename, hit) + "\n")
        return True

    def _lines(self) -> list[str]:
        """The lines already in the file, or none when it does not exist yet."""
        if not self._path.exists():
            return []
        return self._path.read_text(encoding="utf-8").splitlines()

    @staticmethod
    def line_for(filename: str, hit: AudioHit) -> str:
        """One credit line: file name, attribution text, and the page the sound came from.

        Args:
            filename: Downloaded file name.
            hit: Recording the credit describes.

        Returns:
            The formatted credit line.
        """
        source = hit.landing_url or hit.file_url
        return FIELD_SEPARATOR.join([filename, hit.credit_text, f"source: {source}"])
