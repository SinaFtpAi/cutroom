"""The Openverse bridge tool: ``search`` and ``fetch`` operations (task P6.10).

Run as ``python -m openverse.cutroom_node search``, it reads one
request on stdin (architecture.md section 6), asks the Openverse
audio API for openly licensed sound, and writes ``hits.json`` into
``out_dir``. Run as ``fetch``, it downloads one recording the same
way and writes the audio file, a ``source-record.json`` (url, author,
licence, credit line) and a one-line ``credits.txt`` next to it, so
the sound CLI can land all three in the workspace library. The
licence gate runs before any download: a code outside the requested
licences is refused unless ``allowAnyLicence`` is set.

The record endpoint answered HTTP 504 during the old Studio tool's
first run, so ``fetch`` also accepts a ``hits`` input: a saved search
result file to take the hit from instead. The CLI exposes it as
``sound fetch <id> --from <file>``. Two record shapes are accepted,
as a bare JSON list or wrapped in one object under ``hits`` /
``results`` / the CLI envelope's ``result.hits``: the raw Openverse
API records (``license``/``creator``, ``url`` is the file), and the
Cutroom hit documents ``search`` itself writes (``licence``/
``author``, ``url`` is the landing page and ``fileUrl`` is the file;
a saved document without ``fileUrl`` cannot be fetched, because its
``url`` is a page, not audio). Re-run ``sound search`` to refresh an
old saved file.

Finding codes (all registered in the core registry): ``CR-E2130``
when the API or a download fails, ``CR-E2131`` when the licence is
not allowed, and ``CR-E2132`` when the recording is not found.
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import json
import shutil
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Final

from pydantic import BaseModel, ConfigDict, Field

from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr
from openverse.client import (
    ApiSettings,
    AudioClient,
    AudioHit,
    HitNotFoundError,
    OpenverseClient,
    OpenverseError,
    SearchRequest,
)
from openverse.download import Downloader, LicenceRefusedError
from openverse.filters import HitFilter

__all__ = [
    "API_CODE",
    "LICENCE_CODE",
    "NOT_FOUND_CODE",
    "TOOL_VERSION",
    "FetchParams",
    "FetchResponse",
    "SearchParams",
    "SearchResponse",
    "fetch_handler",
    "fetch_hit",
    "main",
    "search_handler",
    "search_hits",
]

TOOL_VERSION: Final = "0.1.0"
"""Openverse tool version reported in every bridge response."""

API_CODE: Final = "CR-E2130"
"""Finding code when the Openverse API or a download fails."""

LICENCE_CODE: Final = "CR-E2131"
"""Finding code when a recording's licence is not in the requested list."""

NOT_FOUND_CODE: Final = "CR-E2132"
"""Finding code when the requested recording cannot be found."""

DEFAULT_LICENCES: Final[tuple[str, ...]] = ("cc0", "by")
"""Licence codes kept by default: CC0 and CC BY, the task P6.10 default."""

PAGE_SIZE: Final = 20
"""Results asked for per search; anonymous Openverse page_size may not exceed 20."""

API_BASE_URL: Final = "https://api.openverse.org/v1"
"""The public Openverse API root. Search and download need no key."""

API_TIMEOUT_SECONDS: Final = 60.0
"""Per-request timeout in seconds, from the old tool's settings."""

USER_AGENT: Final = "cutroom-openverse/0.1"
"""Sent with every request so the API can tell this tool apart."""


def _normalized_licences(licences: Sequence[str]) -> tuple[str, ...]:
    """Lower case, trim and deduplicate requested licence codes, defaulting when empty."""
    codes = tuple(dict.fromkeys(code.strip().lower() for code in licences if code.strip()))
    return codes or DEFAULT_LICENCES


class SearchParams(BaseModel):
    """Params for the search operation.

    Attributes:
        query: Search words.
        licences: Licence codes a hit must carry. Wire: ``licences``.
        limit: Most hits to return, after the local filters.
        min_duration_seconds: Shortest hit to keep, in seconds.
            Wire: ``minDurationSeconds``.
        max_duration_seconds: Longest hit to keep, in seconds.
            Wire: ``maxDurationSeconds``.
        tags: Tags every kept hit must carry.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    query: str = Field(min_length=1)
    licences: list[str] = Field(default=["cc0", "by"])
    limit: int = Field(default=10, ge=1, le=20)
    min_duration_seconds: float | None = Field(default=None, ge=0, alias="minDurationSeconds")
    max_duration_seconds: float | None = Field(default=None, ge=0, alias="maxDurationSeconds")
    tags: list[str] = Field(default_factory=list)


class FetchParams(BaseModel):
    """Params for the fetch operation.

    Attributes:
        id: Openverse recording id from a search result.
        licences: Licence codes a download may carry. Wire: ``licences``.
        allow_any_licence: Download even when the licence is not in
            ``licences``. Wire: ``allowAnyLicence``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    id: str = Field(min_length=1)
    licences: list[str] = Field(default=["cc0", "by"])
    allow_any_licence: bool = Field(default=False, alias="allowAnyLicence")


class SearchResponse(BaseModel):
    """Result of the search operation.

    Attributes:
        outputs: File path under ``hits`` (the ``hits.json`` document
            in the request out_dir). Empty when the search failed.
        findings: Findings the operation produced; a successful
            search produces none.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


class FetchResponse(BaseModel):
    """Result of the fetch operation.

    Attributes:
        outputs: File paths under ``file`` (the audio), ``record``
            (``source-record.json``) and ``credits`` (``credits.txt``)
            in the request out_dir. Empty when the fetch failed.
        findings: Findings the operation produced; a successful
            fetch produces none.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _error_finding(code: str, message: str, hint: str) -> Finding:
    """Build one error finding for a request the handler refuses.

    Args:
        code: Registered finding code (the ``CR-E213x`` range).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def _hit_document(hit: AudioHit) -> dict[str, object]:
    """The ``hits.json`` entry for one hit: what search prints and fetch records.

    Args:
        hit: Parsed Openverse hit.

    Returns:
        The JSON-shaped hit document.
    """
    return {
        "id": hit.id,
        "title": hit.title,
        "author": hit.creator,
        "licence": hit.license,
        "licenceUrl": hit.license_url,
        "credit": hit.credit_text,
        "url": hit.landing_url or hit.file_url,
        "fileUrl": hit.file_url,
        "durationSeconds": hit.duration_seconds,
        "tags": list(hit.tags),
        "filetype": hit.filetype,
    }


def search_hits(
    client: AudioClient, params: SearchParams, request: BridgeRequest
) -> SearchResponse:
    """Search Openverse audio and write ``hits.json`` into the request out_dir.

    Args:
        client: API client (a fake in tests).
        params: Validated search params.
        request: The full bridge request, for its output folders.

    Returns:
        A response with the ``hits`` path, or one ``CR-E2130``
        finding and no outputs when the API cannot be reached.
    """
    try:
        found = client.search(
            SearchRequest(
                text=params.query,
                licenses=_normalized_licences(params.licences),
                page_size=PAGE_SIZE,
            )
        )
    except OpenverseError:
        return SearchResponse(
            outputs={},
            findings=[
                _error_finding(
                    API_CODE,
                    "Openverse search failed.",
                    "Check the network connection, then run cutroom sound search again.",
                )
            ],
        )
    kept = HitFilter(
        params.min_duration_seconds, params.max_duration_seconds, tuple(params.tags)
    ).apply(found)[: params.limit]
    tmp_path = Path(request.tmp_dir) / "hits.json"
    out_path = Path(request.out_dir) / "hits.json"
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(
        json.dumps([_hit_document(hit) for hit in kept], indent=2) + "\n", encoding="utf-8"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(tmp_path), str(out_path))
    log_stderr("info", "Openverse search done.", operation="search", hits=len(kept))
    return SearchResponse(outputs={"hits": str(out_path)})


def _saved_records(document: object) -> list[object]:
    """The record list inside one saved search document.

    A saved file is either the bare list ``search`` writes, the CLI
    ``--json`` envelope (its hits sit under ``result.hits``), or one
    object wrapping the list under ``hits`` or ``results``.

    Args:
        document: The parsed JSON document.

    Returns:
        The records it holds, or an empty list when it holds none.
    """
    if isinstance(document, list):
        return document
    if isinstance(document, dict):
        for key in ("hits", "results"):
            wrapped = document.get(key)
            if isinstance(wrapped, list):
                return wrapped
        result = document.get("result")
        if isinstance(result, dict):
            wrapped = result.get("hits")
            if isinstance(wrapped, list):
                return wrapped
    return []


def _hit_from_saved_record(record: dict[str, object]) -> AudioHit:
    """Build one hit from a saved record, in either accepted shape.

    Cutroom hit documents (recognised by ``fileUrl``, ``licence`` or
    ``author``) spell the same fields differently from raw API
    records and keep the direct file URL in ``fileUrl`` because their
    ``url`` is the landing page; a Cutroom document without
    ``fileUrl`` has no downloadable file and is refused here instead
    of downloading its landing page.

    Args:
        record: One saved record object.

    Returns:
        The parsed hit.

    Raises:
        OpenverseError: When the record carries no id or no file URL.
    """
    if "fileUrl" in record or "licence" in record or "author" in record:
        hit_id = str(record.get("id") or "")
        file_url = str(record.get("fileUrl") or "")
        if not hit_id or not file_url:
            raise OpenverseError(
                "the saved hit has no fileUrl; re-run cutroom sound search to refresh it"
            )
        duration = record.get("durationSeconds")
        raw_tags = record.get("tags")
        return AudioHit(
            id=hit_id,
            title=str(record.get("title") or "untitled"),
            license=str(record.get("licence") or record.get("license") or "").lower(),
            license_url=str(record.get("licenceUrl") or record.get("license_url") or ""),
            creator=str(record.get("author") or record.get("creator") or "unknown creator"),
            duration_seconds=(
                float(duration)
                if isinstance(duration, int | float) and not isinstance(duration, bool)
                else None
            ),
            tags=tuple(
                str(tag) for tag in (raw_tags if isinstance(raw_tags, list) else [])
            ),
            file_url=file_url,
            landing_url=str(record.get("url") or ""),
            attribution=str(record.get("credit") or ""),
            filetype=str(record.get("filetype") or "").lower(),
        )
    return AudioHit.from_api(record)  # type: ignore[arg-type]


def _hit_for_fetch(client: AudioClient, hit_id: str, request: BridgeRequest) -> AudioHit:
    """Resolve one hit for fetch: the saved search results when given, else the record endpoint.

    The saved file may hold raw API records or Cutroom hit documents
    (see the module note), bare or wrapped in an envelope object.

    Args:
        client: API client (a fake in tests).
        hit_id: Openverse recording id to fetch.
        request: The full bridge request; its ``hits`` input, when
            present, is a saved search result file.

    Returns:
        The parsed hit.

    Raises:
        HitNotFoundError: When the id is in neither place, or the
            saved results hold no usable record for the id.
        OpenverseError: When the record endpoint cannot be reached.
    """
    hits_value = request.inputs.get("hits")
    if hits_value is None:
        return client.get_hit(hit_id)
    try:
        document = json.loads(Path(hits_value).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise HitNotFoundError(f"could not read the saved search results: {hits_value}") from error
    for record in _saved_records(document):
        if isinstance(record, dict) and str(record.get("id")) == hit_id:
            try:
                return _hit_from_saved_record(record)
            except OpenverseError as error:
                raise HitNotFoundError(str(error)) from error
    raise HitNotFoundError(f"{hit_id} is not in the saved search results")


def fetch_hit(client: AudioClient, params: FetchParams, request: BridgeRequest) -> FetchResponse:
    """Download one recording with its source record and credit line.

    The file lands in a staging folder under ``tmp_dir`` first and is
    moved into ``out_dir`` only when the download, the record and the
    credit line are all written, so a failed fetch never leaves a
    half-finished recording under its final name.

    Args:
        client: API client (a fake in tests).
        params: Validated fetch params (id, licences, allow-any flag).
        request: The full bridge request, for its folders and inputs.

    Returns:
        A response with ``file``, ``record`` and ``credits`` paths,
        or one error finding (``CR-E2130``, ``CR-E2131`` or
        ``CR-E2132``) and no outputs.
    """
    try:
        hit = _hit_for_fetch(client, params.id, request)
    except HitNotFoundError:
        return FetchResponse(
            outputs={},
            findings=[
                _error_finding(
                    NOT_FOUND_CODE,
                    f'Recording "{params.id}" was not found.',
                    "Run cutroom sound search again and fetch an id it printed, "
                    "or save the search results and pass --from.",
                )
            ],
        )
    except OpenverseError:
        return FetchResponse(
            outputs={},
            findings=[
                _error_finding(
                    API_CODE,
                    "Openverse request failed.",
                    "Check the network connection, then run cutroom sound fetch again.",
                )
            ],
        )
    staging = Path(request.tmp_dir) / "fetch"
    try:
        saved = Downloader(client, _normalized_licences(params.licences)).fetch(
            hit,
            staging,
            staging / "credits.txt",
            allow_any_licence=params.allow_any_licence,
        )
    except LicenceRefusedError as error:
        return FetchResponse(
            outputs={},
            findings=[
                _error_finding(
                    LICENCE_CODE,
                    str(error),
                    "Choose a CC0 or CC BY recording, or pass --licence including "
                    f"{hit.license or 'its licence'} to download it anyway.",
                )
            ],
        )
    except (OpenverseError, OSError):
        return FetchResponse(
            outputs={},
            findings=[
                _error_finding(
                    API_CODE,
                    "The recording could not be downloaded.",
                    "Check the network connection and free disk space, then run "
                    "cutroom sound fetch again.",
                )
            ],
        )
    record = {
        "id": hit.id,
        "title": hit.title,
        "path": saved.name,
        "kind": "sfx",
        "url": hit.landing_url or hit.file_url,
        "fileUrl": hit.file_url,
        "author": hit.creator,
        "licence": hit.license,
        "licenceUrl": hit.license_url,
        "credit": hit.credit_text,
    }
    record_tmp = staging / "source-record.json"
    record_tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    out_dir = Path(request.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    destinations = {
        "file": (saved, out_dir / saved.name),
        "record": (record_tmp, out_dir / "source-record.json"),
        "credits": (staging / "credits.txt", out_dir / "credits.txt"),
    }
    outputs: dict[str, str] = {}
    for key, (source, destination) in destinations.items():
        shutil.move(str(source), str(destination))
        outputs[key] = str(destination)
    log_stderr(
        "info",
        "Openverse fetch done.",
        operation="fetch",
        fileName=saved.name,
        licence=hit.license,
    )
    return FetchResponse(outputs=outputs)


def _default_client() -> OpenverseClient:
    """The real Openverse client with the shipped API settings."""
    return OpenverseClient(
        ApiSettings(
            base_url=API_BASE_URL,
            timeout_seconds=API_TIMEOUT_SECONDS,
            user_agent=USER_AGENT,
        )
    )


@node("search", SearchParams, SearchResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def search_handler(params: SearchParams, request: BridgeRequest) -> SearchResponse:
    """Search Openverse audio for the sound CLI.

    Args:
        params: Validated search params.
        request: The full bridge request, for its output folders.

    Returns:
        The search response: ``hits.json`` on success, one error
        finding (``CR-E2130``) on failure.
    """
    return search_hits(_default_client(), params, request)


@node("fetch", FetchParams, FetchResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def fetch_handler(params: FetchParams, request: BridgeRequest) -> FetchResponse:
    """Download one Openverse recording for the sound CLI.

    Args:
        params: Validated fetch params.
        request: The full bridge request, for its folders and inputs.

    Returns:
        The fetch response: file, record and credits paths on
        success, one error finding on failure.
    """
    return fetch_hit(_default_client(), params, request)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m openverse.cutroom_node <operation>``.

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
