"""MediaPipe Face Landmarker, reduced to the head row the JSON expects.

The detector runs in MediaPipe's video mode, so its landmark tracking uses
the previous frame and the head centre does not jitter on a still face.
Only the face oval is used: MediaPipe sees no shoulders, so `shoulder_w`
stays 0 (unknown) until a later task reads it from the matte.
"""

from __future__ import annotations

import os
import urllib.request
from pathlib import Path
from typing import TYPE_CHECKING, Any

from headtrack.geometry import HeadSample

if TYPE_CHECKING:
    from collections.abc import Sequence

    import numpy as np
    from numpy.typing import NDArray

# The model card and code are Apache-2.0 (mediapipe repository, face
# landmarker model card); the allow list records that as `mediapipe`.
MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
    "face_landmarker/float16/1/face_landmarker.task"
)
MODEL_FILE = "face_landmarker.task"

# Hair sits above the forehead landmark by roughly this share of the face
# height. It is the one constant the matte calibration of reel 15 tunes;
# it is named here so the @real test can point at it by name.
HEAD_TOP_ABOVE_FOREHEAD_RATIO = 0.45


def model_path() -> Path:
    """Returns the cached model path, downloading it on first use.

    The weights are never committed (constitution C7): they live in the
    gitignored Cutroom model cache, the same cache the matte tools use.

    Returns:
        Path of the `face_landmarker.task` model file.
    """
    override = os.environ.get("CUTROOM_FACE_LANDMARKER_MODEL")
    if override:
        return Path(override)
    path = Path.home() / ".cache" / "cutroom" / "models" / MODEL_FILE
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".download")
        urllib.request.urlretrieve(MODEL_URL, temporary)
        temporary.replace(path)
    return path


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
        from mediapipe.tasks import python as mp_python
        from mediapipe.tasks.python import vision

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
        import mediapipe as mp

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
