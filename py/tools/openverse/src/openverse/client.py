"""Talks to the Openverse audio API: search, one record by id, and the file stream.

Ported from the old Studio ``system/tools/openverse`` tool (task
P6.10): the API needs no key, anonymous ``page_size`` may not exceed
20, and a single licence code such as ``by`` can time out, so search
asks for commercial-use results and keeps the wanted licence codes
itself.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from typing import Any, BinaryIO, Protocol

MILLISECONDS_PER_SECOND = 1000.0
ACCEPT_JSON = "application/json"
ACCEPT_ANY = "*/*"
COMMERCIAL_USE = "commercial"
# Licence codes whose use the Openverse ``license_type=commercial``
# filter admits (public-domain and attribution-only codes, including
# share-alike). A search that wants any other code (``by-nc`` and
# kin) cannot send that filter: it would return zero hits, so it
# omits it and the local licence filter keeps only the wanted codes.
COMMERCIAL_CODES = frozenset({"cc0", "by", "by-sa", "pdm"})
UNKNOWN_CREATOR = "unknown creator"
# The only URL schemes this tool opens. File URLs come from API records
# (untrusted), and ``urllib`` would otherwise read ``file://`` paths
# from disk or fetch ``ftp://`` URLs.
ALLOWED_URL_SCHEMES = frozenset({"https", "http"})


class OpenverseError(RuntimeError):
    """The API could not be reached, or it sent a reply this tool cannot read."""


class HitNotFoundError(OpenverseError):
    """The requested recording does not exist in the API or the saved search results."""


@dataclass(frozen=True)
class ApiSettings:
    """How to reach the Openverse API.

    Attributes:
        base_url: API root, for example ``https://api.openverse.org/v1``.
        timeout_seconds: Per-request timeout in seconds.
        user_agent: Sent with every request so the API can tell this tool apart.
    """

    base_url: str
    timeout_seconds: float
    user_agent: str


@dataclass(frozen=True)
class SearchRequest:
    """One search: the words, and the licence codes a result must carry.

    Attributes:
        text: Search words.
        licenses: Licence codes (lower case) a hit must carry.
        page_size: Results asked for in one page.
    """

    text: str
    licenses: tuple[str, ...]
    page_size: int


@dataclass(frozen=True)
class AudioHit:
    """One audio result, with the fields the filters, the credits and the download need.

    Attributes:
        id: Openverse recording id.
        title: Recording title.
        license: Licence code, lower case (for example ``cc0``).
        license_url: Licence text URL, when the API sends one.
        creator: Author name, or ``unknown creator``.
        duration_seconds: Length in seconds, when measured.
        tags: Tag names on the recording.
        file_url: Direct file URL to download.
        landing_url: Source page URL for the recording.
        attribution: Credit text from the API, when it sends one.
        filetype: File extension without a dot, lower case.
        raw: The API record this hit was built from.
    """

    id: str
    title: str
    license: str
    license_url: str
    creator: str
    duration_seconds: float | None
    tags: tuple[str, ...]
    file_url: str
    landing_url: str
    attribution: str
    filetype: str
    raw: dict[str, Any] = field(default_factory=dict, compare=False, repr=False)

    @classmethod
    def from_api(cls, data: dict[str, Any]) -> AudioHit:
        """Build a hit from one API record.

        Args:
            data: One result object from the audio endpoint.

        Returns:
            The parsed hit.

        Raises:
            OpenverseError: When the record carries no id or no file URL.
        """
        hit_id = str(data.get("id") or "")
        file_url = str(data.get("url") or "")
        if not hit_id or not file_url:
            raise OpenverseError("a result has no id or no file url")
        duration_ms = data.get("duration")
        duration = (
            float(duration_ms) / MILLISECONDS_PER_SECOND
            if isinstance(duration_ms, int | float) and not isinstance(duration_ms, bool)
            else None
        )
        raw_tags = data.get("tags")
        tags = tuple(
            str(tag.get("name", ""))
            for tag in (raw_tags if isinstance(raw_tags, list) else [])
            if isinstance(tag, dict)
        )
        return cls(
            id=hit_id,
            title=str(data.get("title") or "untitled"),
            license=str(data.get("license") or "").lower(),
            license_url=str(data.get("license_url") or ""),
            creator=str(data.get("creator") or UNKNOWN_CREATOR),
            duration_seconds=duration,
            tags=tags,
            file_url=file_url,
            landing_url=str(data.get("foreign_landing_url") or data.get("detail_url") or ""),
            attribution=str(data.get("attribution") or ""),
            filetype=str(data.get("filetype") or "").lower(),
            raw=dict(data),
        )

    @property
    def credit_text(self) -> str:
        """The attribution to credit. Built from the title and creator when the API sends none."""
        if self.attribution:
            return self.attribution
        return (
            f'"{self.title}" by {self.creator}, licence {self.license.upper()} ({self.license_url})'
        )


class AudioClient(Protocol):
    """The Openverse calls the download and bridge layers need.

    Tests pass an in-memory fake with the same three methods, so the
    handlers never touch the network in a test run.
    """

    def search(self, request: SearchRequest) -> list[AudioHit]:
        """Return the hits matching one search request."""
        ...

    def get_hit(self, hit_id: str) -> AudioHit:
        """Return the hit with one Openverse id."""
        ...

    def open_file(self, url: str) -> AbstractContextManager[BinaryIO]:
        """Open one file URL as a readable byte stream."""
        ...


class OpenverseClient:
    """Reads the audio endpoints of one Openverse API. No key is sent."""

    def __init__(self, settings: ApiSettings) -> None:
        """Keep the API settings (base URL, timeout, user agent).

        Args:
            settings: API root, timeout and user agent.
        """
        self._settings = settings

    def search(self, request: SearchRequest) -> list[AudioHit]:
        """The results for one search that carry one of the requested licence codes.

        The API times out on a single licence code such as ``by`` (HTTP
        504 in the old tool's measurements), so when every wanted code
        permits commercial use the request asks for commercial-use
        results and keeps only the wanted codes here. When any wanted
        code is non-commercial (``by-nc`` and kin) that filter would
        hide every wanted hit, so it is omitted instead and the same
        local filter does all the keeping.

        Args:
            request: Search words, wanted licence codes and page size.

        Returns:
            The matching hits, in API order.

        Raises:
            OpenverseError: When the reply cannot be read.
        """
        params: dict[str, Any] = {"q": request.text, "page_size": request.page_size}
        if request.licenses and all(code in COMMERCIAL_CODES for code in request.licenses):
            params["license_type"] = COMMERCIAL_USE
        query = urllib.parse.urlencode(params)
        payload = self._get_json(f"{self._settings.base_url}/audio/?{query}")
        results = payload.get("results")
        if not isinstance(results, list):
            raise OpenverseError("the search reply has no results list")
        wanted = frozenset(request.licenses)
        hits = [AudioHit.from_api(item) for item in results if isinstance(item, dict)]
        return [hit for hit in hits if hit.license in wanted]

    def get_hit(self, hit_id: str) -> AudioHit:
        """One audio record by its Openverse id.

        Args:
            hit_id: Openverse recording id from a search result.

        Returns:
            The parsed hit.

        Raises:
            HitNotFoundError: When the API answers 404 for the id.
            OpenverseError: When the reply cannot be read.
        """
        payload = self._get_json(f"{self._settings.base_url}/audio/{urllib.parse.quote(hit_id)}/")
        return AudioHit.from_api(payload)

    def open_file(self, url: str) -> Any:
        """An open response for the file at ``url``. The caller reads and closes it.

        Args:
            url: File URL from a hit record.

        Returns:
            The opened response, usable as a context manager.

        Raises:
            OpenverseError: When the URL is not ``https`` or ``http``
                (``file://``, ``ftp://`` and others are refused before
                any request), or the file cannot be reached.
        """
        require_web_url(url)
        return self._open(url, ACCEPT_ANY)

    def _get_json(self, url: str) -> dict[str, Any]:
        """The JSON object at ``url``. Raises OpenverseError when the reply is not one."""
        with self._open(url, ACCEPT_JSON) as response:
            body = response.read()
        try:
            payload = json.loads(body.decode("utf-8"))
        except ValueError as error:
            # json.JSONDecodeError and UnicodeDecodeError are both ValueError.
            raise OpenverseError(f"{url} did not return valid JSON: {error}") from error
        if not isinstance(payload, dict):
            raise OpenverseError(f"{url} did not return a JSON object")
        return payload

    def _open(self, url: str, accept: str) -> Any:
        """Open ``url`` with the user agent set. HTTP 404 is a miss, not a failure."""
        require_web_url(url)
        request = urllib.request.Request(
            url,
            headers={"User-Agent": self._settings.user_agent, "Accept": accept},
        )
        try:
            return _WEB_ONLY_OPENER.open(request, timeout=self._settings.timeout_seconds)
        except urllib.error.HTTPError as error:
            if error.code == 404:
                raise HitNotFoundError(f"no recording at {url} (HTTP 404)") from error
            raise OpenverseError(f"could not reach {url}: {error}") from error
        except (urllib.error.URLError, OSError) as error:
            raise OpenverseError(f"could not reach {url}: {error}") from error


def require_web_url(url: str) -> None:
    """Refuse any URL whose scheme is not ``https`` or ``http``.

    Args:
        url: URL about to be opened.

    Raises:
        OpenverseError: When the scheme is anything else, or missing.
    """
    scheme = urllib.parse.urlsplit(url).scheme.lower()
    if scheme not in ALLOWED_URL_SCHEMES:
        raise OpenverseError(f"refused to open {url!r}: only https and http URLs are allowed")


class _WebOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follows redirects only to ``https`` and ``http`` URLs.

    The stock handler also follows a redirect to ``ftp://``, so a file
    host could otherwise send the download off the web schemes.
    """

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        """Refuse the redirect when its target is not a web URL."""
        require_web_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


# One opener for every request, so the redirect rule always applies.
_WEB_ONLY_OPENER = urllib.request.build_opener(_WebOnlyRedirectHandler)
