"""The local HTTP server: the page, the preview clips and the saved choices.

Only the standard library is used. The server listens on loopback only, serves a fixed set of
routes and answers everything else with 404. Clips answer HTTP Range requests, so the browser
can seek inside a video.
"""

from __future__ import annotations

import json
import re
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import BinaryIO, Final
from urllib.parse import urlsplit

from takepick.choices import (
    MAXIMUM_BODY_BYTES,
    ChoicesError,
    ChoicesStore,
    ChoicesValidator,
)
from takepick.config import ENCODING, TakesConfig
from takepick.manifest import CLIP_NAME_PATTERN, CLIPS_URL_PREFIX, Manifest

PAGE_DIR: Final[Path] = Path(__file__).resolve().parent / "page"
BIND_ADDRESS: Final[str] = "127.0.0.1"
PAGE_ROUTES: Final[frozenset[str]] = frozenset({"/", "/picks.html"})
ASSET_TYPES: Final[dict[str, str]] = {
    "/picks.js": "application/javascript; charset=utf-8",
    "/picks.css": "text/css; charset=utf-8",
}
HTML_TYPE: Final[str] = "text/html; charset=utf-8"
JSON_TYPE: Final[str] = "application/json; charset=utf-8"
CLIP_TYPES: Final[dict[str, str]] = {".mp4": "video/mp4", ".jpg": "image/jpeg"}
VIDEO_SUFFIX: Final[str] = ".mp4"
CHOICES_READ_ROUTE: Final[str] = "/choices.json"
CHOICES_WRITE_ROUTE: Final[str] = "/choices"
# A single "bytes=start-end" or "bytes=start-" range. Anything else gets the whole file.
RANGE_PATTERN: Final[re.Pattern[str]] = re.compile(r"bytes=([0-9]+)-([0-9]*)")
COPY_CHUNK_BYTES: Final[int] = 64 * 1024


class PicksRequestHandler(BaseHTTPRequestHandler):
    """Answers the page, the assets, the clips, the saved choices and the POST of choices."""

    def do_GET(self) -> None:
        """Serve the page, an asset, a clip or the saved choices, or answer 404."""
        route = urlsplit(self.path).path
        if route == CHOICES_READ_ROUTE:
            self._send_choices()
        elif route in PAGE_ROUTES:
            self._send_file(self._picks_server.config.page_path, HTML_TYPE, None)
        elif route in ASSET_TYPES:
            self._send_file(
                PAGE_DIR / route.removeprefix("/"), ASSET_TYPES[route], None
            )
        elif route.startswith(CLIPS_URL_PREFIX):
            self._send_clip(route.removeprefix(CLIPS_URL_PREFIX))
        else:
            self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:
        """Validate the posted choices, then replace the saved file."""
        if urlsplit(self.path).path != CHOICES_WRITE_ROUTE:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        choices = self._read_choices()
        if choices is None:
            return
        origin = self.headers.get("Origin")
        if origin and origin != f"http://{self.headers.get('Host')}":
            self._reject("origin does not match this local page")
            return
        self._picks_server.store.write(choices)
        self.send_response(HTTPStatus.NO_CONTENT)
        self.end_headers()

    def end_headers(self) -> None:
        """Advertise byte ranges on every response, before the headers are sent."""
        self.send_header("Accept-Ranges", "bytes")
        super().end_headers()

    @property
    def _picks_server(self) -> PicksServer:
        """Return the server that accepted this request.

        Returns:
            The picks server.

        Raises:
            TypeError: If the handler runs inside another kind of server.
        """
        server = self.server
        if not isinstance(server, PicksServer):
            raise TypeError("PicksRequestHandler must run inside a PicksServer")
        return server

    def _send_clip(self, name: str) -> None:
        """Send a preview clip or poster from the clips folder.

        Args:
            name: The file name taken from the route.
        """
        if CLIP_NAME_PATTERN.fullmatch(name) is None:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        clip = self._picks_server.config.clips_dir / name
        content_type = CLIP_TYPES.get(clip.suffix, "application/octet-stream")
        range_header = (
            self.headers.get("Range") if clip.suffix == VIDEO_SUFFIX else None
        )
        self._send_file(clip, content_type, range_header)

    def _send_file(
        self, path: Path, content_type: str, range_header: str | None
    ) -> None:
        """Send a file, or the byte range that a Range header asks for.

        Args:
            path: The file to send.
            content_type: The media type to advertise.
            range_header: The Range request header, or None for the whole file.
        """
        if not path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        size = path.stat().st_size
        match = (
            RANGE_PATTERN.fullmatch(range_header.strip())
            if range_header is not None
            else None
        )
        if match is None:
            self._send_whole(path, content_type, size)
            return
        start = int(match.group(1))
        if start >= size:
            self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        last = match.group(2)
        end = min(int(last), size - 1) if last else size - 1
        if end < start:
            self._send_whole(path, content_type, size)
            return
        self._send_part(path, content_type, start, end, size)

    def _send_whole(self, path: Path, content_type: str, size: int) -> None:
        """Send a whole file with status 200.

        Args:
            path: The file to send.
            content_type: The media type to advertise.
            size: The size of the file in bytes.
        """
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with path.open("rb") as handle:
            self._copy(handle, size)

    def _send_part(
        self, path: Path, content_type: str, start: int, end: int, size: int
    ) -> None:
        """Send one byte range of a file with status 206.

        Args:
            path: The file to send.
            content_type: The media type to advertise.
            start: The first byte to send.
            end: The last byte to send, inclusive.
            size: The size of the file in bytes.
        """
        length = end - start + 1
        self.send_response(HTTPStatus.PARTIAL_CONTENT)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(length))
        self.end_headers()
        with path.open("rb") as handle:
            handle.seek(start)
            self._copy(handle, length)

    def _send_choices(self) -> None:
        """Send the saved choices as stored, never from a cache."""
        body = self._picks_server.store.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", JSON_TYPE)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _copy(self, handle: BinaryIO, length: int) -> None:
        """Copy a number of bytes from an open file to the client in chunks.

        Args:
            handle: The file, already positioned at the first byte to send.
            length: The number of bytes to send.
        """
        remaining = length
        try:
            while remaining > 0:
                chunk = handle.read(min(COPY_CHUNK_BYTES, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            # Browsers cancel a range when playback pauses or seeks, which is not an error.
            pass

    def _read_choices(self) -> dict[str, object] | None:
        """Read and validate the JSON body of a POST.

        The error response is sent here, so the caller only checks for None.

        Returns:
            The validated choices, or None when the body was rejected.
        """
        length = self._declared_length()
        if length is None or length > MAXIMUM_BODY_BYTES:
            self._reject(
                f"body must declare a length of at most {MAXIMUM_BODY_BYTES} bytes"
            )
            return None
        body = self.rfile.read(length)
        try:
            data: object = json.loads(body.decode(ENCODING))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._reject("body is not valid JSON")
            return None
        try:
            return self._picks_server.validator.validate(data)
        except ChoicesError as error:
            self._reject(str(error))
            return None

    def _declared_length(self) -> int | None:
        """Return the Content-Length header as a number.

        Returns:
            The declared body length, or None when the header is missing or not a number.
        """
        value = self.headers.get("Content-Length")
        if value is None or not (value.isascii() and value.isdigit()):
            return None
        return int(value)

    def _reject(self, message: str) -> None:
        """Answer 400 and close the connection, since the body may not have been read.

        Args:
            message: The reason sent in the error page.
        """
        self.close_connection = True
        self.send_error(HTTPStatus.BAD_REQUEST, message)


class PicksServer(ThreadingHTTPServer):
    """A threaded loopback server for one reel's page, clips and choices.

    Args:
        config: The reel's takes.yaml, for the file locations.
        manifest: The manifest that the page was built from, for the checks.
        address: The host and port to bind.
    """

    def __init__(
        self, config: TakesConfig, manifest: Manifest, address: tuple[str, int]
    ) -> None:
        """Create the store and the validator, then bind the socket.

        Args:
            config: The reel's takes.yaml.
            manifest: The manifest that the page was built from.
            address: The host and port to bind.
        """
        self.config = config
        self.store = ChoicesStore(config.choices_path)
        self.validator = ChoicesValidator(manifest)
        super().__init__(address, PicksRequestHandler)
