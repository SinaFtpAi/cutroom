"""Video Depth Anything (Small model) depth for one video, via the upstream clone.

The upstream code is not packaged in this repo: setup.sh clones it at a
pinned commit into ``~/.cache/cutroom/models/depth/vda`` and downloads
the Small checkpoint (Apache-2.0) next to it. :func:`run_depth` runs the
clone's ``run.py`` as a subprocess with this tool's Python, exactly like
the Studio ``run.sh``, and reports the two videos it writes:
``<name>_src.mp4`` (the decoded source) and ``<name>_vis.mp4`` (the
depth video, brighter means closer).

Only the Small model is wired in. The Base and Large Video Depth
Anything weights are non-commercial and constitution C6 forbids them;
do not add them to this tool.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

__all__ = [
    "CHECKPOINT_PATH",
    "CHECKPOINT_SHA256",
    "MODELS_DIR",
    "VDA_COMMIT",
    "VDA_DIR",
    "VDA_REPO",
    "DepthReport",
    "DepthSetupError",
    "extract_still",
    "probe_fps",
    "probe_frame_count",
    "run_depth",
    "sha256_file",
    "trim_clip",
]

MODELS_DIR: Path = Path.home() / ".cache" / "cutroom" / "models" / "depth"
"""Model cache holding the upstream clone and the Small checkpoint."""

VDA_DIR: Path = MODELS_DIR / "vda"
"""Pinned Video Depth Anything clone folder, run as a subprocess."""

CHECKPOINT_PATH: Path = MODELS_DIR / "checkpoints" / "video_depth_anything_vits.pth"
"""Small-model checkpoint downloaded by setup.sh (about 116 MB)."""

VDA_REPO: str = "https://github.com/DepthAnything/Video-Depth-Anything"
"""Upstream repository setup.sh clones."""

VDA_COMMIT: str = "4f5ae23172ba60fd7bc11ef671cca678842c7072"
"""Upstream commit setup.sh checks out (the Studio tool's pinned commit)."""

CHECKPOINT_SHA256: str = "13379300b739e659f076a59d52e9801bd8d38c541a7e71f73bbca4dcfb013609"
"""SHA-256 of the Studio-cached Small checkpoint (HF LFS hash)."""

_SHA256_CHUNK_BYTES: int = 1024 * 1024
"""Read size while hashing the checkpoint, so it never sits in RAM."""

INPUT_SIZE: int = 518
"""Network input size the Studio tool measured with (``run.py --input_size``)."""


class DepthSetupError(RuntimeError):
    """The upstream clone or the Small checkpoint is missing or corrupt."""


@dataclass(frozen=True)
class DepthReport:
    """What one depth run produced.

    Attributes:
        depth_path: The ``<name>_vis.mp4`` depth video.
        source_path: The ``<name>_src.mp4`` decoded source video.
        frames: Frame count of the source clip.
    """

    depth_path: Path
    source_path: Path
    frames: int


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


def probe_frame_count(source: Path) -> int:
    """Count the frames of the first video stream with ffprobe.

    Args:
        source: Video file to probe.

    Returns:
        The frame count stated by the container, or the duration times
        the frame rate rounded, when no count is stated.

    Raises:
        RuntimeError: When ffprobe cannot read the file or finds no stream.
    """
    command = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=nb_frames,duration,r_frame_rate",
        "-of",
        "json",
        str(source),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        msg = f"ffprobe failed to read {source}: {result.stderr.strip()}"
        raise RuntimeError(msg)
    streams: list[dict[str, object]] = json.loads(result.stdout)["streams"]
    if not streams:
        msg = f"no video stream found in {source}"
        raise RuntimeError(msg)
    stream = streams[0]
    raw_frames = str(stream.get("nb_frames", ""))
    if raw_frames.isdigit():
        return int(raw_frames)
    fps = Fraction(str(stream.get("r_frame_rate", "30/1")))
    if fps.denominator == 0:
        fps = Fraction(30, 1)
    return round(float(str(stream.get("duration", "0"))) * float(fps))


def probe_fps(source: Path) -> float:
    """Read the frame rate of the first video stream with ffprobe.

    Cue ranges arrive in frames (task P8.06's planner works in source
    frames), so a beat warning needs the rate to turn frames into the
    seconds its 4 s threshold is stated in.

    Args:
        source: Video file to probe.

    Returns:
        The frame rate as a float, such as 30.0.

    Raises:
        RuntimeError: When ffprobe cannot read the file or the rate.
    """
    command = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=r_frame_rate",
        "-of",
        "json",
        str(source),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        msg = f"ffprobe failed to read {source}: {result.stderr.strip()}"
        raise RuntimeError(msg)
    streams: list[dict[str, object]] = json.loads(result.stdout)["streams"]
    if not streams:
        msg = f"no video stream found in {source}"
        raise RuntimeError(msg)
    rate = Fraction(str(streams[0].get("r_frame_rate", "30/1")))
    if rate.denominator == 0 or rate.numerator == 0:
        return 30.0
    return float(rate)


def trim_clip(
    source: Path, out: Path, *, start_frame: int, frame_count: int, fps: float
) -> Path:
    """Cut one cue range out of a clip into its own small file.

    Depth runs per beat (task P8.10): only the frames a cue needs are
    inferred, so the handler trims each planned range first and runs
    the engine on the trim. Seeking to ``start_frame / fps`` seconds
    and capping the frame count keeps the trim frame-exact at the
    planned boundaries.

    Args:
        source: Input video.
        out: Trimmed clip path to write.
        start_frame: First source frame of the range.
        frame_count: Frames to keep in the trim.
        fps: Clip frame rate, turning frames into seek seconds.

    Returns:
        The trimmed clip path it wrote.

    Raises:
        RuntimeError: When ffmpeg fails to write the trim.
    """
    out.parent.mkdir(parents=True, exist_ok=True)
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{start_frame / fps:.6f}",
        "-i",
        str(source),
        "-frames:v",
        str(frame_count),
        "-an",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        str(out),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        msg = f"trimming {source} at frame {start_frame} failed: {result.stderr.strip()[-2000:]}"
        raise RuntimeError(msg)
    return out


def extract_still(source: Path, frame: int, fps: float, out: Path) -> Path:
    """Grab one frame of a clip as a PNG still.

    The dav2-small-onnx engine infers depth per still (task P8.10), so
    the handler grabs the midpoint frame of each beat with this helper.

    Args:
        source: Input video.
        frame: Source frame index to grab.
        fps: Clip frame rate, turning the frame into seek seconds.
        out: PNG path to write.

    Returns:
        The still path it wrote.

    Raises:
        RuntimeError: When ffmpeg fails to grab the frame.
    """
    out.parent.mkdir(parents=True, exist_ok=True)
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{frame / fps:.6f}",
        "-i",
        str(source),
        "-frames:v",
        "1",
        str(out),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        msg = f"grabbing frame {frame} of {source} failed: {result.stderr.strip()[-2000:]}"
        raise RuntimeError(msg)
    return out


def run_depth(
    source: Path,
    output_dir: Path,
    *,
    max_res: int,
    grayscale: bool,
    device: str,
    vda_dir: Path = VDA_DIR,
    checkpoint_path: Path = CHECKPOINT_PATH,
    log: Callable[[str], None] | None = None,
) -> DepthReport:
    """Run upstream ``run.py`` on one video and report its two outputs.

    The subprocess runs with this process's Python (the bridge runs the
    tool with its ``ml`` extra installed), the clone as its working
    directory because ``run.py`` reads ``./checkpoints`` relative to it,
    and ``CUDA_VISIBLE_DEVICES`` emptied when the run must stay on the
    CPU, which is how the upstream picks its device. The clone's
    ``checkpoints`` folder is a symlink setup.sh points at the model
    cache, so ``checkpoint_path`` only documents where the weights live;
    the handler verifies it before calling.

    Args:
        source: Input video.
        output_dir: Folder upstream writes ``<name>_src/_vis.mp4`` into.
        max_res: Long side of the decoded frames, in pixels.
        grayscale: Write the depth video in grayscale instead of inferno.
        device: ``cuda`` or ``cpu``.
        vda_dir: Pinned upstream clone folder.
        checkpoint_path: Small-model checkpoint (verified by the caller).
        log: Progress sink for human lines. Defaults to ``print``.

    Returns:
        The depth and source video paths upstream wrote, and the frame
        count of the clip.

    Raises:
        DepthSetupError: When the clone has no ``run.py``.
        RuntimeError: When the upstream run fails or writes no depth video.
    """
    emit = log if log is not None else print
    run_script = vda_dir / "run.py"
    if not run_script.is_file():
        msg = f"upstream run.py is missing at {run_script}; run setup.sh first"
        raise DepthSetupError(msg)
    output_dir.mkdir(parents=True, exist_ok=True)
    frames = probe_frame_count(source)

    command = [
        sys.executable,
        "run.py",
        "--input_video",
        str(source),
        "--output_dir",
        str(output_dir),
        "--encoder",
        "vits",
        "--input_size",
        str(INPUT_SIZE),
        "--max_res",
        str(max_res),
    ]
    if grayscale:
        command.append("--grayscale")
    env = dict(os.environ)
    existing_pythonpath = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{vda_dir}{os.pathsep}{existing_pythonpath}" if existing_pythonpath else str(vda_dir)
    )
    if device == "cpu":
        env["CUDA_VISIBLE_DEVICES"] = ""
    emit(f"depth: running upstream run.py on {device} ({frames} frames)")
    result = subprocess.run(
        command, cwd=str(vda_dir), env=env, check=False, capture_output=True, text=True
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()[-2000:]
        msg = f"upstream depth run failed with exit {result.returncode}: {detail}"
        raise RuntimeError(msg)

    stem = source.stem
    depth_path = output_dir / f"{stem}_vis.mp4"
    source_path = output_dir / f"{stem}_src.mp4"
    if not depth_path.is_file():
        msg = f"upstream depth run wrote no depth video at {depth_path}"
        raise RuntimeError(msg)
    return DepthReport(depth_path=depth_path, source_path=source_path, frames=frames)
