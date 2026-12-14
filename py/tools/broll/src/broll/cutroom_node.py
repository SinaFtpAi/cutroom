"""The B-roll bridge tool: ``index`` and ``search`` operations (P7.12).

Run as ``python -m broll.cutroom_node index``, it reads one request on
stdin (architecture.md section 6), scans the given folders read-only and
writes ``index.json`` with the rights-cleared assets and every excluded
file. Run as ``search``, it ranks those assets against a query: either
over freshly given ``roots`` or over a saved ``index`` input the CLI
passes from ``<workspace>/.cutroom/broll-index.json``. Search is
read-only and returns only rights-cleared candidates, so an item without
rights can never be added to an edit (feature F-59).

Finding codes (all registered in the core registry): ``CR-E2150`` when an
index fails and ``CR-E2151`` when a search has nothing to search or its
saved index cannot be read.
"""

# cutroom_py ships no py.typed marker; this keeps the workspace-root
# mypy run (which installs cutroom_py untyped) in step.
# mypy: disable-error-code="import-untyped"
from __future__ import annotations

import json
import math
import shutil
import sys
from pathlib import Path
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field

from broll.index import BrollIndexError, IndexedAsset, scan_roots
from broll.search import search_assets
from cutroom_py.node import node, run
from cutroom_py.protocol import BridgeRequest, Finding, Severity, log_stderr

__all__ = [
    "INDEX_CODE",
    "SEARCH_CODE",
    "TOOL_VERSION",
    "IndexParams",
    "IndexResponse",
    "SearchParams",
    "SearchResponse",
    "index_handler",
    "index_to_request",
    "main",
    "search_handler",
    "search_to_request",
]

TOOL_VERSION: Final = "0.1.0"
"""B-roll tool version reported in every bridge response."""

INDEX_CODE: Final = "CR-E2150"
"""Finding code when a B-roll index cannot be built."""

SEARCH_CODE: Final = "CR-E2151"
"""Finding code when a B-roll search has nothing to search."""

DEFAULT_TOP_K: Final = 3
"""Candidates per search by default (the Studio shortlist's top-3)."""


class IndexParams(BaseModel):
    """Params for the index operation.

    Attributes:
        roots: Folder paths to scan read-only.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    roots: list[str] = Field(min_length=1)


class SearchParams(BaseModel):
    """Params for the search operation.

    Attributes:
        query: Words to search the library for.
        roots: Folders to scan fresh; empty searches the saved index input.
        top_k: Most candidates to return. Wire: ``topK``.
        desired_duration_seconds: Trim length wanted per candidate.
            Wire: ``desiredDurationSeconds``.
    """

    model_config = ConfigDict(strict=True, extra="forbid", populate_by_name=True)

    query: str = Field(min_length=1)
    roots: list[str] = Field(default_factory=list)
    top_k: int = Field(default=DEFAULT_TOP_K, ge=1, le=20, alias="topK")
    desired_duration_seconds: float | None = Field(
        default=None, gt=0, alias="desiredDurationSeconds"
    )


class IndexResponse(BaseModel):
    """Result of the index operation.

    Attributes:
        outputs: File path under ``index`` (the ``index.json`` document).
            Empty when indexing failed.
        findings: Findings the operation produced; success has none.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


class SearchResponse(BaseModel):
    """Result of the search operation.

    Attributes:
        outputs: File path under ``results`` (the ``search.json`` document).
            Empty when the search failed.
        findings: Findings the operation produced; success has none.
    """

    model_config = ConfigDict(strict=True, extra="forbid")

    outputs: dict[str, str]
    findings: list[Finding] = Field(default_factory=list)


def _error_finding(code: str, message: str, hint: str) -> Finding:
    """Build one error finding for a request the handler refuses.

    Args:
        code: Registered finding code (the ``CR-E215x`` range).
        message: One sentence saying what is wrong.
        hint: One sentence saying what to do instead.

    Returns:
        The error finding.
    """
    return Finding(code=code, severity=Severity.ERROR, message=message, hint=hint)


def _index_document(
    roots: list[Path],
    assets: list[IndexedAsset],
    excluded: list[dict[str, str]],
) -> dict[str, object]:
    """Build the ``index.json`` document the CLI saves in the workspace.

    Args:
        roots: Resolved scanned roots.
        assets: Rights-cleared indexed assets.
        excluded: One record per rejected media file.

    Returns:
        The index document.
    """
    return {
        "tool": "broll",
        "toolVersion": TOOL_VERSION,
        "roots": [str(root) for root in roots],
        "indexedCount": len(assets),
        "excluded": excluded,
        "assets": [asset.to_dict() for asset in assets],
    }


def _write_document(
    document: dict[str, object], request: BridgeRequest, filename: str
) -> str:
    """Write one JSON document through the tmp folder into ``out_dir``.

    Writing to the tmp folder first and moving at the end means a killed
    operation never leaves a half-written document under its final name.

    Args:
        document: JSON-ready document to write.
        request: The full bridge request, for its output folders.
        filename: Output file name inside ``out_dir``.

    Returns:
        The final output path.
    """
    tmp_path = Path(request.tmp_dir) / filename
    out_path = Path(request.out_dir) / filename
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(tmp_path), str(out_path))
    return str(out_path)


def index_to_request(params: IndexParams, request: BridgeRequest) -> IndexResponse:
    """Index the given folders read-only and write ``index.json``.

    Args:
        params: Validated index params (the roots to scan).
        request: The full bridge request, for its output folders.

    Returns:
        A response with the ``index`` path, or one ``CR-E2150`` finding
        and no outputs when a folder cannot be scanned.
    """
    roots = [Path(root) for root in params.roots]
    try:
        assets, excluded = scan_roots(roots)
    except BrollIndexError as error:
        return IndexResponse(
            outputs={},
            findings=[
                _error_finding(
                    INDEX_CODE,
                    f"B-roll index failed: {error}",
                    "Run cutroom broll index with folders that exist, then run again.",
                )
            ],
        )
    document = _index_document([root.resolve() for root in roots], assets, excluded)
    index_path = _write_document(document, request, "index.json")
    log_stderr(
        "info",
        "B-roll index done.",
        operation="index",
        indexedCount=len(assets),
        excludedCount=len(excluded),
    )
    return IndexResponse(outputs={"index": index_path})


def _assets_from_index(document: object) -> tuple[list[IndexedAsset], list[dict[str, str]]]:
    """Rebuild indexed assets and exclusions from a saved index document.

    Args:
        document: Parsed ``index.json`` content. Only the shape this tool
            writes is trusted here; anything else raises ``ValueError``.

    Returns:
        The rebuilt assets and exclusion records.

    Raises:
        ValueError: When the document is not an index this tool wrote.
    """
    if not isinstance(document, dict):
        raise ValueError("saved B-roll index is not an index document")
    raw_assets = document.get("assets")
    raw_excluded = document.get("excluded")
    if not isinstance(raw_assets, list) or not isinstance(raw_excluded, list):
        raise ValueError("saved B-roll index has no assets list")
    # Roots the saved document was indexed from. An asset still has to
    # sit inside one of them, resolved, before it is searched.
    document_roots: list[Path] = []
    raw_roots = document.get("roots")
    if isinstance(raw_roots, list):
        for raw_root in raw_roots:
            if isinstance(raw_root, str) and raw_root.strip():
                document_roots.append(Path(raw_root).resolve())
    assets: list[IndexedAsset] = []
    for entry in raw_assets:
        if not isinstance(entry, dict):
            raise ValueError("saved B-roll index holds a malformed asset entry")
        # The index file is user-editable, so the scan gates run again
        # here: a candidate is dropped, never searched, when its licence
        # is empty or "unknown", its duration is negative, or its
        # resolved path is empty or outside every allowed root.
        license_name = entry.get("license")
        if (
            not isinstance(license_name, str)
            or not license_name.strip()
            or license_name.strip().lower() == "unknown"
        ):
            continue
        raw_path = entry.get("path")
        if not isinstance(raw_path, str) or not raw_path.strip():
            continue
        resolved_path = Path(raw_path).resolve()
        raw_root = entry.get("root")
        asset_root = (
            Path(raw_root).resolve()
            if isinstance(raw_root, str) and raw_root.strip()
            else None
        )
        # The document roots are the folders the index was built from, so
        # they bound the search when present; a tampered per-asset root
        # must not widen them. Older documents without a roots list fall
        # back to the asset's own recorded root.
        if document_roots:
            allowed_roots = list(document_roots)
        elif asset_root is not None:
            allowed_roots = [asset_root]
        else:
            allowed_roots = []
        matched_root = next(
            (root for root in allowed_roots if resolved_path.is_relative_to(root)), None
        )
        if matched_root is None:
            continue
        raw_duration = entry.get("duration")
        duration: float | None
        if isinstance(raw_duration, int | float) and not isinstance(raw_duration, bool):
            candidate_duration = float(raw_duration)
            if candidate_duration < 0 or not math.isfinite(candidate_duration):
                continue
            duration = candidate_duration
        else:
            duration = None
        raw_tags = entry.get("tags")
        assets.append(
            IndexedAsset(
                path=resolved_path,
                root=asset_root if asset_root is not None else matched_root,
                license=license_name.strip(),
                source=str(entry.get("source", "")),
                tags=(
                    tuple(str(tag) for tag in raw_tags) if isinstance(raw_tags, list) else ()
                ),
                description=str(entry.get("description", "")),
                duration=duration,
            )
        )

    def _excluded_rows(raw: list[Any]) -> list[dict[str, str]]:
        """Keep only well-formed exclusion rows from the saved document."""
        rows: list[dict[str, str]] = []
        for item in raw:
            if isinstance(item, dict):
                rows.append(
                    {"path": str(item.get("path", "")), "reason": str(item.get("reason", ""))}
                )
        return rows

    return assets, _excluded_rows(raw_excluded)


def search_to_request(params: SearchParams, request: BridgeRequest) -> SearchResponse:
    """Search rights-cleared B-roll assets and write ``search.json``.

    Args:
        params: Validated search params (query, optional roots and top-k).
        request: The full bridge request; its ``index`` input, when given
            and no roots are named, is a saved index document to search.

    Returns:
        A response with the ``results`` path, or one ``CR-E2151`` finding
        and no outputs when there is nothing to search.
    """
    roots = [Path(root) for root in params.roots]
    excluded: list[dict[str, str]] = []
    if roots:
        try:
            assets, excluded = scan_roots(roots)
        except BrollIndexError as error:
            return SearchResponse(
                outputs={},
                findings=[
                    _error_finding(
                        SEARCH_CODE,
                        f"B-roll search failed: {error}",
                        "Pass --folder with folders that exist, or run "
                        "cutroom broll index first, then run again.",
                    )
                ],
            )
    else:
        index_value = request.inputs.get("index")
        if index_value is None:
            return SearchResponse(
                outputs={},
                findings=[
                    _error_finding(
                        SEARCH_CODE,
                        "B-roll search has no folders and no saved index.",
                        "Run cutroom broll index <folders> first, or pass "
                        "--folder <dir> to this search.",
                    )
                ],
            )
        try:
            document = json.loads(Path(index_value).read_text(encoding="utf-8"))
            assets, excluded = _assets_from_index(document)
        except (OSError, ValueError, json.JSONDecodeError) as error:
            return SearchResponse(
                outputs={},
                findings=[
                    _error_finding(
                        SEARCH_CODE,
                        f"B-roll search could not read the saved index: {error}",
                        "Run cutroom broll index <folders> again to rebuild the index.",
                    )
                ],
            )
    candidates = search_assets(
        params.query,
        assets,
        top_k=params.top_k,
        desired_duration_seconds=params.desired_duration_seconds,
    )
    document: dict[str, object] = {
        "query": params.query,
        "indexedCount": len(assets),
        "excluded": excluded,
        "candidates": candidates,
    }
    results_path = _write_document(document, request, "search.json")
    log_stderr(
        "info",
        "B-roll search done.",
        operation="search",
        candidates=len(candidates),
        indexedCount=len(assets),
    )
    return SearchResponse(outputs={"results": results_path})


@node("index", IndexParams, IndexResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def index_handler(params: IndexParams, request: BridgeRequest) -> IndexResponse:
    """Index B-roll folders for the broll CLI.

    Args:
        params: Validated index params.
        request: The full bridge request, for its output folders.

    Returns:
        The index response: the index path on success, one ``CR-E2150``
        finding on failure.
    """
    return index_to_request(params, request)


@node("search", SearchParams, SearchResponse, tool_version=TOOL_VERSION)  # type: ignore[untyped-decorator]
def search_handler(params: SearchParams, request: BridgeRequest) -> SearchResponse:
    """Search the B-roll library for the broll CLI.

    Args:
        params: Validated search params.
        request: The full bridge request, for its index input and folders.

    Returns:
        The search response: the results path on success, one ``CR-E2151``
        finding on failure.
    """
    return search_to_request(params, request)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m broll.cutroom_node <operation>``.

    Args:
        argv: Arguments without the program name. Defaults to ``sys.argv[1:]``.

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
