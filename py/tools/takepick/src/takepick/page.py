"""Write picks.html: the page shell, the manifest as JSON, and the script tag for picks.js.

The shell is generic. The reel's own text (title, intro, source) is escaped and placed in it, and
the manifest goes in a JSON script element, with "<" escaped so no value can end the element early.
"""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Final

from takepick.config import ENCODING
from takepick.manifest import Manifest

# A JSON string may hold "<" as this escape, which keeps "</script>" out of the element.
LESS_THAN_ESCAPE: Final[str] = "\\u003c"
PAGE_TEMPLATE: Final[str] = (
    """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} | Choose takes</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family="""
    """Vazirmatn:wght@400;700&amp;display=swap">
<link rel="stylesheet" href="/picks.css">
</head>
<body>
<header><div><h1>Choose the takes</h1><p>{title}</p></div>
<div class="save"><button id="save" type="button">Save choices</button>"""
    """<span id="status" role="status" aria-live="polite">"""
    """Loading saved choices...</span></div></header>
<main><p class="intro">{intro}</p>
<p class="source">Source footage: <bdi dir="ltr">{source}</bdi></p>
<nav id="nav" aria-label="Jump to line"></nav><form id="picks"></form></main>
<script type="application/json" id="data">{data}</script>
<script src="/picks.js"></script>
</body>
</html>
"""
)


class PageWriter:
    """Writes the generated picks.html for one manifest."""

    def write(self, manifest: Manifest, path: Path) -> None:
        """Write the page.

        Args:
            manifest: The manifest to embed.
            path: The picks.html file to write. Its folder must exist.
        """
        data = json.dumps(manifest.to_json(), ensure_ascii=False).replace(
            "<", LESS_THAN_ESCAPE
        )
        page = PAGE_TEMPLATE.format(
            title=html.escape(manifest.title),
            intro=html.escape(manifest.intro),
            source=html.escape(manifest.source),
            data=data,
        )
        path.write_text(page, encoding=ENCODING)
