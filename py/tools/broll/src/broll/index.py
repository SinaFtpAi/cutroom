"""Scan B-roll folders read-only and keep only rights-cleared media.

Port of Studio ``shortlist.py`` scanning. Rights sidecar format (either
``<media>.rights.json`` or ``rights.json`` in the same directory keyed by
filename)::

    {
      "license": "owned",
      "allowed": true,
      "source": "camera archive",
      "tags": ["terminal", "typing", "night"],
      "description": "Close-up of hands typing on keyboard",
      "duration": 8.5
    }

Media files without a valid rights record (``allowed: true`` and a
non-empty ``license``) or resolved paths outside the selected roots are
excluded, so an item without rights can never be added to an edit.
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

MEDIA_EXTENSIONS: Final[frozenset[str]] = frozenset(
    {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"}
)


class BrollIndexError(ValueError):
    """A B-roll folder that cannot be indexed, named in one finding."""


@dataclass(frozen=True)
class IndexedAsset:
    """A verified, rights-cleared media asset inside an allowed root.

    Attributes:
        path: Resolved media path.
        root: Resolved root the asset was found under.
        license: Rights licence name from the sidecar.
        source: Rights source text from the sidecar.
        tags: Search tags from the sidecar.
        description: Human description from the sidecar.
        duration: Duration in seconds, when known.
    """

    path: Path
    root: Path
    license: str
    source: str
    tags: tuple[str, ...]
    description: str
    duration: float | None

    def to_dict(self) -> dict[str, object]:
        """Return the asset as a JSON-ready object.

        Returns:
            The asset document written into the index file.
        """
        return {
            "path": str(self.path),
            "root": str(self.root),
            "license": self.license,
            "source": self.source,
            "tags": list(self.tags),
            "description": self.description,
            "duration": self.duration,
        }


def _is_within_roots(path: Path, roots: list[Path]) -> Path | None:
    """Return the matching resolved root if ``path`` resolves inside ``roots``.

    Args:
        path: Candidate path (a symlink resolves to its target, so a link
            escaping the roots stops matching them).
        roots: Resolved allowed roots.

    Returns:
        The matching root, or None.
    """
    resolved = path.resolve()
    for root in roots:
        if resolved.is_relative_to(root):
            return root
    return None


def _probe_duration(path: Path) -> float | None:
    """Read media duration via ffprobe when not provided in the rights record.

    Args:
        path: Media file to probe.

    Returns:
        The duration in seconds, or None when ffprobe cannot read it.
    """
    try:
        result = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "json",
                str(path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        # A missing or unstartable ffprobe is the documented None, not a
        # crash that kills the whole scan.
        return None
    if result.returncode != 0:
        return None
    try:
        raw = json.loads(result.stdout).get("format", {}).get("duration")
        return float(raw) if raw is not None else None
    except (json.JSONDecodeError, ValueError, TypeError, AttributeError):
        return None


def _load_rights_record(media_path: Path, roots: list[Path]) -> dict[str, Any] | None:
    """Load a rights record from ``<media>.rights.json`` or folder ``rights.json``.

    Args:
        media_path: Media file whose rights are wanted.
        roots: Resolved allowed roots; a sidecar resolving outside them
            (through a symlink) is ignored.

    Returns:
        The rights record, or None when neither sidecar holds one.

    Raises:
        json.JSONDecodeError: When a sidecar holds malformed JSON.
        OSError: When a sidecar cannot be read.
        UnicodeDecodeError: When a sidecar is not valid UTF-8.
    """
    sidecar = media_path.with_name(f"{media_path.name}.rights.json")
    if sidecar.is_file() and _is_within_roots(sidecar, roots) is not None:
        data = json.loads(sidecar.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None

    folder_rights = media_path.parent / "rights.json"
    if folder_rights.is_file() and _is_within_roots(folder_rights, roots) is not None:
        data = json.loads(folder_rights.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            entry = data.get(media_path.name)
            return entry if isinstance(entry, dict) else None
    return None


def scan_roots(roots: list[Path]) -> tuple[list[IndexedAsset], list[dict[str, str]]]:
    """Scan selected root folders read-only.

    Args:
        roots: Folders to scan. Each must exist.

    Returns:
        Rights-cleared assets and one exclusion record per rejected file.

    Raises:
        BrollIndexError: When a root folder does not exist.
    """
    resolved_roots = [root.resolve() for root in roots]
    for root in resolved_roots:
        if not root.is_dir():
            raise BrollIndexError(f"root directory not found: {root}")

    assets: list[IndexedAsset] = []
    excluded: list[dict[str, str]] = []

    for root in resolved_roots:
        for candidate in sorted(root.rglob("*")):
            if candidate.is_dir():
                continue
            if candidate.suffix.lower() not in MEDIA_EXTENSIONS:
                continue

            matched_root = _is_within_roots(candidate, resolved_roots)
            if matched_root is None:
                excluded.append({"path": str(candidate), "reason": "outside selected roots"})
                continue

            try:
                rights = _load_rights_record(candidate, resolved_roots)
            except json.JSONDecodeError:
                excluded.append({"path": str(candidate), "reason": "malformed rights JSON"})
                continue
            except (OSError, UnicodeDecodeError):
                # An unreadable or non-UTF-8 sidecar excludes only this
                # file; it must not kill the whole index or search.
                excluded.append({"path": str(candidate), "reason": "unreadable rights record"})
                continue

            if rights is None:
                excluded.append({"path": str(candidate), "reason": "missing rights record"})
                continue

            raw_license = rights.get("license")
            license_name = raw_license.strip() if isinstance(raw_license, str) else ""
            allowed = rights.get("allowed") is True
            if not allowed or not license_name or license_name.lower() == "unknown":
                excluded.append({"path": str(candidate), "reason": "rights not cleared"})
                continue

            raw_duration = rights.get("duration")
            duration = (
                float(raw_duration)
                if isinstance(raw_duration, int | float) and not isinstance(raw_duration, bool)
                else _probe_duration(candidate)
            )
            raw_tags = rights.get("tags", [])
            tags = tuple(str(tag) for tag in raw_tags) if isinstance(raw_tags, list) else ()
            assets.append(
                IndexedAsset(
                    path=candidate.resolve(),
                    root=matched_root,
                    license=license_name,
                    source=str(rights.get("source", "")),
                    tags=tags,
                    description=str(rights.get("description", "")),
                    duration=duration,
                )
            )

    return assets, excluded
