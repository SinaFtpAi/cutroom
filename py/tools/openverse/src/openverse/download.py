"""Downloads one hit into a folder after checking its licence, and credits it."""

from __future__ import annotations

import re
import shutil
import urllib.parse
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING

from openverse.credits import CreditsFile

if TYPE_CHECKING:
    from openverse.client import AudioClient, AudioHit

SLUG_MAX_LENGTH = 60
UNKNOWN_EXTENSION = "bin"
ID_PREFIX_LENGTH = 8
PARTIAL_SUFFIX = ".part"


class LicenceRefusedError(ValueError):
    """The hit's licence is not on the allowed list, so it is not downloaded."""


class Downloader:
    """Fetches a hit's file, names it, and adds its credit line."""

    def __init__(self, client: AudioClient, allowed_licenses: Sequence[str]) -> None:
        """Keep the client and the lower cased licence codes a download may carry.

        Args:
            client: Client that opens the hit's file URL.
            allowed_licenses: Licence codes a download may carry.
        """
        self._client = client
        self._allowed = frozenset(code.lower() for code in allowed_licenses)

    def fetch(
        self,
        hit: AudioHit,
        folder: Path,
        credits_path: Path,
        allow_any_licence: bool = False,
    ) -> Path:
        """Download ``hit`` into ``folder`` and credit it in ``credits_path``.

        A file that is already in the folder is not downloaded again;
        its credit is still checked.

        Args:
            hit: Recording to download.
            folder: Folder the file lands in.
            credits_path: Credits file to append the line to.
            allow_any_licence: Download even when the licence is not allowed.

        Returns:
            The downloaded file path.

        Raises:
            LicenceRefusedError: When the licence is not allowed and
                ``allow_any_licence`` is false. Raised before any
                download starts.
        """
        if not allow_any_licence and hit.license not in self._allowed:
            allowed = ", ".join(sorted(self._allowed))
            raise LicenceRefusedError(
                f"{hit.id}: licence {hit.license or 'unknown'} is not in [{allowed}]; "
                "pass --allow-licence to download it anyway"
            )
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / self.file_name(hit)
        if not target.exists():
            self._save(hit, target)
        CreditsFile(credits_path).add(target.name, hit)
        return target

    def _save(self, hit: AudioHit, target: Path) -> None:
        """Stream the file to a partial name, then rename it.

        A broken download then never looks finished under its final name.
        """
        partial = target.with_name(target.name + PARTIAL_SUFFIX)
        with (
            self._client.open_file(hit.file_url) as response,
            partial.open("wb") as handle,
        ):
            shutil.copyfileobj(response, handle)
        partial.replace(target)

    @staticmethod
    def file_name(hit: AudioHit) -> str:
        """``<first 8 chars of the id>-<slug of the title>.<extension>``, safe on every OS.

        Args:
            hit: Recording to name.

        Returns:
            The library file name for the hit.
        """
        extension = hit.filetype or Path(urllib.parse.urlparse(hit.file_url).path).suffix.lstrip(
            "."
        )
        slug = re.sub(r"[^a-z0-9]+", "-", hit.title.lower()).strip("-")[:SLUG_MAX_LENGTH]
        extension = extension.lower() or UNKNOWN_EXTENSION
        return f"{hit.id[:ID_PREFIX_LENGTH]}-{slug or 'sound'}.{extension}"
