"""Rank rights-cleared B-roll assets against a search query.

Scoring follows the Studio shortlist weights: tokens from the query are
matched against the asset sidecar tags (weight 2.0), filename stem
(weight 1.5) and description (weight 1.0), normalized by the query token
count. Only assets the index kept (rights cleared, inside the roots)
reach this module, so search can never surface unlicensed media.
"""

from __future__ import annotations

import re
from typing import Final

from broll.index import IndexedAsset

TOKEN_RE: Final = re.compile(r"[a-zA-Z0-9\u0600-\u06FF]+")
STOPWORDS: Final[frozenset[str]] = frozenset(
    {"an", "as", "at", "by", "in", "is", "it", "of", "on", "or", "the", "to"}
)
DEFAULT_TRIM_DURATION: Final = 3.0
"""Trim length offered when the caller names no desired duration."""


def tokenize(text: str) -> set[str]:
    """Extract lowercase alphanumeric and Persian tokens, skipping stopwords.

    Args:
        text: Free text to tokenize.

    Returns:
        The token set (short stopwords dropped).
    """
    return {
        token.lower()
        for token in TOKEN_RE.findall(text)
        if len(token) > 1 and token.lower() not in STOPWORDS
    }


def search_assets(
    query: str,
    assets: list[IndexedAsset],
    *,
    top_k: int = 3,
    desired_duration_seconds: float | None = None,
) -> list[dict[str, object]]:
    """Return the best-matching rights-cleared assets for one query.

    Args:
        query: Words to search for, such as ``typing keyboard night``.
        assets: Rights-cleared indexed assets.
        top_k: Maximum candidates to return.
        desired_duration_seconds: Trim length wanted; clamped to each
            clip's duration. Defaults to :data:`DEFAULT_TRIM_DURATION`.

    Returns:
        Candidates sorted by score, each with its licence, matched terms
        and a trim clamped to the clip length.
    """
    desired_duration = (
        max(0.5, desired_duration_seconds)
        if desired_duration_seconds is not None
        else DEFAULT_TRIM_DURATION
    )
    query_tokens = tokenize(query)

    scored: list[tuple[float, IndexedAsset, list[str]]] = []
    for asset in assets:
        tag_tokens = tokenize(" ".join(asset.tags))
        name_tokens = tokenize(asset.path.stem.replace("_", " ").replace("-", " "))
        description_tokens = tokenize(asset.description)

        tag_hits = query_tokens & tag_tokens
        name_hits = query_tokens & name_tokens
        description_hits = query_tokens & description_tokens
        all_hits = sorted(tag_hits | name_hits | description_hits)
        if not all_hits:
            continue

        raw_score = 2.0 * len(tag_hits) + 1.5 * len(name_hits) + 1.0 * len(description_hits)
        normalized_score = round(raw_score / max(len(query_tokens), 1), 3)
        scored.append((normalized_score, asset, all_hits))

    scored.sort(key=lambda item: (-item[0], str(item[1].path)))
    candidates: list[dict[str, object]] = []
    for score, asset, hits in scored[:top_k]:
        trim_end = (
            round(min(desired_duration, asset.duration), 3)
            if asset.duration is not None
            else round(desired_duration, 3)
        )
        candidates.append(
            {
                "path": str(asset.path),
                "score": score,
                "matchedTerms": hits,
                "trimStart": 0.0,
                "trimEnd": trim_end,
                "license": asset.license,
                "source": asset.source,
                "tags": list(asset.tags),
                "description": asset.description,
                "duration": asset.duration,
            }
        )
    return candidates
