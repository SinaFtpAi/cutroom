"""MediaPipe Face Landmarker, reduced to the head row the JSON expects.

The detector runs in MediaPipe's video mode, so its landmark tracking uses
the previous frame and the head centre does not jitter on a still face.
Only the face oval is used: MediaPipe sees no shoulders, so `shoulder_w`
stays 0 (unknown) until a later task reads it from the matte.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import tempfile
import urllib.request
from pathlib import Path
from typing import TYPE_CHECKING, Any

from headtrack.geometry import HeadSample

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    import numpy as np
    from numpy.typing import NDArray

# The model card and code are Apache-2.0 (mediapipe repository, face
# landmarker model card); the allow list records that as `mediapipe`.
MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
    "face_landmarker/float16/1/face_landmarker.task"
)
MODEL_FILE = "face_landmarker.task"

# SHA-256 of the float16 `face_landmarker.task` at MODEL_URL, measured on
# the downloaded file (2026-12-14). Every cached, downloaded and override
# file must match it before MediaPipe loads it, following the mattehq
# tool's pinned-weights pattern.
MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"

# Read size while hashing a weights file, so hashing never holds the whole
# model in RAM either.
_SHA256_CHUNK_BYTES = 1024 * 1024

# Seconds one model download may take before it is refused as failed.
DOWNLOAD_TIMEOUT_SECONDS = 120


class FaceLandmarkerWeightsError(RuntimeError):
    """The face landmarker weights are missing, corrupt, or fail verification."""


def sha256_file(path: Path) -> str:
    """Hash one file with SHA-256, streaming it in chunks.

    Args:
        path: File to hash.

    Returns:
        The lowercase hex SHA-256 digest.
    """
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(_SHA256_CHUNK_BYTES)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _download_model(url: str, destination: Path) -> None:
    """Download one model file with a timeout, streaming it to disk.

    Args:
        url: Model URL to fetch.
        destination: Unique temporary path the download lands in.

    Raises:
        OSError: When the network or the write fails.
    """
    response_stream = urllib.request.urlopen(url, timeout=DOWNLOAD_TIMEOUT_SECONDS)
    with response_stream, destination.open("wb") as handle:
        shutil.copyfileobj(response_stream, handle)


def ensure_model_weights(
    cache_path: Path,
    *,
    expected_sha256: str = MODEL_SHA256,
    model_url: str = MODEL_URL,
    downloader: Callable[[str, Path], None] | None = None,
) -> Path:
    """Return the verified face landmarker weights file.

    A cached file whose SHA-256 matches ``expected_sha256`` is returned
    without any network work. Otherwise the model is downloaded into a
    unique temporary sibling (concurrent runs never share one path), the
    hash is verified, and only then is it moved over the cache path, so a
    corrupt or partial download never reaches MediaPipe.

    Args:
        cache_path: Where the verified weights live.
        expected_sha256: SHA-256 the weights file must match.
        model_url: URL downloaded when the cache misses.
        downloader: Download callable writing ``url`` to a path, injectable
            for tests. Defaults to a timed streaming download.

    Returns:
        Path of the verified weights file.

    Raises:
        FaceLandmarkerWeightsError: When the download fails or the
            downloaded file fails the SHA-256 check.
    """
    if cache_path.is_file() and sha256_file(cache_path) == expected_sha256:
        return cache_path
    download = downloader if downloader is not None else _download_model
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(dir=cache_path.parent, suffix=".download")
    os.close(descriptor)
    temporary = Path(temporary_name)
    try:
        download(model_url, temporary)
    except OSError as error:
        temporary.unlink(missing_ok=True)
        msg = f"download of the face landmarker model from {model_url} failed: {error}"
        raise FaceLandmarkerWeightsError(msg) from error
    try:
        got = sha256_file(temporary)
    except OSError as error:
        temporary.unlink(missing_ok=True)
        msg = f"downloaded face landmarker model could not be read: {error}"
        raise FaceLandmarkerWeightsError(msg) from error
    if got != expected_sha256:
        temporary.unlink(missing_ok=True)
        msg = (
            f"SHA-256 mismatch for face_landmarker.task: got {got}, "
            f"want {expected_sha256}. Refusing to load corrupt weights."
        )
        raise FaceLandmarkerWeightsError(msg)
    temporary.replace(cache_path)
    return cache_path


# Hair sits above the forehead landmark by roughly this share of the face
# height. It is the one constant the matte calibration of reel 15 tunes;
# it is named here so the @real test can point at it by name.
HEAD_TOP_ABOVE_FOREHEAD_RATIO = 0.45


def model_path() -> Path:
    """Returns the verified model path, downloading it on first use.

    The weights are never committed (constitution C7): they live in the
    gitignored Cutwright model cache, the same cache the matte tools use.
    An env override is trusted only after the same SHA-256 check, and a
    mismatch refuses instead of overwriting the user's file.

    Returns:
        Path of the verified `face_landmarker.task` model file.

    Raises:
        FaceLandmarkerWeightsError: When an override file is missing or
            fails the SHA-256 check, or the cache download fails.
    """
    override = os.environ.get("CUTWRIGHT_FACE_LANDMARKER_MODEL")
    if override:
        path = Path(override)
        if not path.is_file():
            msg = f"face landmarker model override {path} does not exist"
            raise FaceLandmarkerWeightsError(msg)
        got = sha256_file(path)
        if got != MODEL_SHA256:
            msg = (
                f"SHA-256 mismatch for face landmarker model override {path}: "
                f"got {got}, want {MODEL_SHA256}. Refusing to load corrupt weights."
            )
            raise FaceLandmarkerWeightsError(msg)
        return path
    return ensure_model_weights(Path.home() / ".cache" / "cutwright" / "models" / MODEL_FILE)


def sample_from_landmarks(
    landmarks: Sequence[tuple[float, float]],
    width: int,
    height: int,
) -> HeadSample | None:
    """Builds one head row from normalized face landmarks.

    The x centre is the midpoint of the face oval's bounding box, which is
    the same point the matte track's head-centre measurement approximates
    for a frontal face. The top is the forehead landmark raised by
    {@link HEAD_TOP_ABOVE_FOREHEAD_RATIO} face heights, because the hair
    above the forehead is part of the head the matte measures.

    Args:
        landmarks: Landmark points as normalized (x, y), 0 to 1.
        width: Frame width in pixels.
        height: Frame height in pixels.

    Returns:
        The head sample in pixels, or None when no point is usable.
    """
    if not landmarks:
        return None
    xs = [x for x, _ in landmarks]
    ys = [y for _, y in landmarks]
    face_height = max(ys) - min(ys)
    if face_height <= 0:
        return None
    top = max(0.0, min(ys) - HEAD_TOP_ABOVE_FOREHEAD_RATIO * face_height)
    return HeadSample(
        top_y=round(top * height, 1),
        center_x=round((min(xs) + max(xs)) / 2 * width, 1),
        shoulder_w=None,
    )


class MediaPipeFaceDetector:
    """Face Landmarker in video mode, one face per frame."""

    def __init__(self) -> None:
        """Loads the task file and creates the video-mode landmarker."""
        # Imported here so the geometry, tests and the missing-model path do
        # not require the optional camera stack at module import time.
        from mediapipe.tasks import python as mp_python  # type: ignore[import-untyped]  # reason: no py.typed
        from mediapipe.tasks.python import vision  # type: ignore[import-untyped]  # reason: no py.typed

        options = vision.FaceLandmarkerOptions(
            base_options=mp_python.BaseOptions(model_asset_path=str(model_path())),
            running_mode=vision.RunningMode.VIDEO,
            num_faces=1,
        )
        self._landmarker = vision.FaceLandmarker.create_from_options(options)

    def detect(self, frame: NDArray[np.uint8], timestamp_ms: int) -> HeadSample | None:
        """Detects the face in a BGR frame and returns its head row.

        Args:
            frame: BGR frame at the proxy size.
            timestamp_ms: Frame time in milliseconds; video mode requires
                strictly increasing times.

        Returns:
            The head sample in proxy pixels, or None when no face is found.
        """
        import mediapipe as mp  # type: ignore[import-untyped]  # reason: no py.typed

        rgb = frame[:, :, ::-1].copy()
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        result = self._landmarker.detect_for_video(image, timestamp_ms)
        faces: list[Any] = result.face_landmarks
        if not faces:
            return None
        points = [(float(point.x), float(point.y)) for point in faces[0]]
        return sample_from_landmarks(points, frame.shape[1], frame.shape[0])

    def close(self) -> None:
        """Releases the MediaPipe graph."""
        self._landmarker.close()
