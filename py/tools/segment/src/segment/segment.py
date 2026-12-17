"""Track one object through a clip with Meta SAM 2.1, from click points and/or a box.

Usage (from this folder, under the GPU lock):
    flock ~/.cache/cutroom/gpu.lock uv run segment <clip.mp4> <out_mask.mp4> \
        --point X,Y [--point X,Y ...] [--box X1,Y1,X2,Y2] [--frame N]

At least one of --point or --box is required. --point is repeatable; every
point is a positive click (label 1). --box is one box, top left corner then
bottom right corner, in pixels.

Examples:
    --point 1024,2219
    --point 1024,2219 --point 1197,1094 --point 513,2668
    --box 0,650,1920,2950 --point 1024,2219 --point 1197,1094 --point 513,2668

X,Y are pixel coordinates in the clip's own frame (top left is 0,0). N is
the frame that holds the click or box (default 0). The output is a
grayscale mask video: white is the tracked object, black is not. The
masks run forward from frame N to the end, and backward from N to the
start when N > 0.

SAM 2 itself is not packaged here: setup.sh clones it at a pinned commit
into ``~/.cache/cutroom/models/segment/sam2`` and downloads the 0.9 GB
checkpoint next to it. torch and SAM are imported lazily inside
:func:`track_clip`, so importing this module never loads the ML stack.
"""

from __future__ import annotations

import argparse
import hashlib
import subprocess
import sys
import tempfile
import time
from contextlib import nullcontext
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np

if TYPE_CHECKING:
    from collections.abc import Callable

    from numpy.typing import NDArray

__all__ = [
    "CHECKPOINT_PATH",
    "CHECKPOINT_SHA256",
    "MODELS_DIR",
    "SAM2_COMMIT",
    "SAM2_DIR",
    "SAM2_REPO",
    "SAM_ENGINES",
    "TINY_CHECKPOINT_PATH",
    "TINY_CHECKPOINT_SHA256",
    "TINY_CONFIG",
    "SamEngine",
    "TrackReport",
    "extract_frames",
    "main",
    "parse_box",
    "parse_xy",
    "probe",
    "sha256_file",
    "track_clip",
    "trim_clip",
    "write_mask_video",
]

MODELS_DIR: Path = Path.home() / ".cache" / "cutroom" / "models" / "segment"
"""Model cache holding the SAM 2 clone and the checkpoint (setup.sh)."""

SAM2_DIR: Path = MODELS_DIR / "sam2"
"""Pinned SAM 2 clone folder, added to sys.path at run time."""

CHECKPOINT_PATH: Path = MODELS_DIR / "checkpoints" / "sam2.1_hiera_large.pt"
"""SAM 2.1 hiera-large checkpoint downloaded by setup.sh (about 0.9 GB)."""

SAM2_REPO: str = "https://github.com/facebookresearch/sam2"
"""Upstream SAM 2 repository setup.sh clones."""

SAM2_COMMIT: str = "2b90b9f5ceec907a1c18123530e92e794ad901a4"
"""SAM 2 commit setup.sh checks out (the Studio tool's pinned commit)."""

CHECKPOINT_SHA256: str = "2647878d5dfa5098f2f8649825738a9345572bae2d4350a2468587ece47dd318"
"""SHA-256 of the Studio-cached sam2.1_hiera_large.pt setup.sh downloads."""

CONFIG: str = "configs/sam2.1/sam2.1_hiera_l.yaml"
"""SAM 2 video predictor config inside the clone, resolved by the package."""

TINY_CONFIG: str = "configs/sam2.1/sam2.1_hiera_t.yaml"
"""SAM 2 tiny video predictor config inside the clone (the CPU engine, P8.10)."""

TINY_CHECKPOINT_PATH: Path = MODELS_DIR / "checkpoints" / "sam2.1_hiera_tiny.pt"
"""SAM 2.1 hiera-tiny checkpoint downloaded by setup.sh (about 156 MB)."""

TINY_CHECKPOINT_SHA256: str = "7402e0d864fa82708a20fbd15bc84245c2f26dff0eb43a4b5b93452deb34be69"
"""SHA-256 of sam2.1_hiera_tiny.pt, verified against the official download."""


@dataclass(frozen=True)
class SamEngine:
    """One SAM 2.1 engine: its predictor config and pinned checkpoint.

    Attributes:
        name: Engine name presets and bridge params use.
        config: Predictor config path inside the SAM 2 clone.
        checkpoint_path: Checkpoint file setup.sh downloads.
        checkpoint_sha256: SHA-256 the checkpoint must match.
        cpu_seconds_per_frame: Planning CPU seconds per tracked frame.
            Not a measurement: P8.12's bench replaces it, and the
            finding that quotes it says "estimated".
    """

    name: str
    config: str
    checkpoint_path: Path
    checkpoint_sha256: str
    cpu_seconds_per_frame: float


SAM_ENGINES: dict[str, SamEngine] = {
    # The tiny engine is the CPU default (task P8.10): far smaller than
    # hiera-large, so a 3 s beat tracks inside the CPU time budget.
    "sam21-tiny": SamEngine(
        name="sam21-tiny",
        config=TINY_CONFIG,
        checkpoint_path=TINY_CHECKPOINT_PATH,
        checkpoint_sha256=TINY_CHECKPOINT_SHA256,
        cpu_seconds_per_frame=2.5,
    ),
    "sam2.1-large": SamEngine(
        name="sam2.1-large",
        config=CONFIG,
        checkpoint_path=CHECKPOINT_PATH,
        checkpoint_sha256=CHECKPOINT_SHA256,
        cpu_seconds_per_frame=4.0,
    ),
}
"""Every SAM 2.1 engine this tool runs, by engine name."""

MIB: int = 2**20

_SHA256_CHUNK_BYTES: int = 1024 * 1024
"""Read size while hashing the checkpoint, so 0.9 GB never sits in RAM."""


@dataclass(frozen=True)
class TrackReport:
    """What one tracking run produced and how fast it ran.

    Attributes:
        frames: Frames in the clip (also the mask video frame count).
        seconds: Wall seconds of the propagation loop.
        device: Device the predictor actually ran on, ``cuda`` or ``cpu``.
        frames_without_mask: Frames with no mask (written black).
    """

    frames: int
    seconds: float
    device: str
    frames_without_mask: int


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


def probe(clip: Path) -> tuple[int, int, Fraction]:
    """Return width, height and frame rate of the first video stream.

    Args:
        clip: Video file to probe with ffprobe.

    Returns:
        Width, height, and the exact frame rate.
    """
    out = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,r_frame_rate",
            "-of",
            "csv=p=0",
            str(clip),
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    width, height, rate = out.split(",")
    return int(width), int(height), Fraction(rate)


def extract_frames(clip: Path, folder: Path) -> int:
    """Write every frame as JPEG 00000.jpg, 00001.jpg, ... for the SAM predictor.

    Args:
        clip: Input video.
        folder: Folder receiving the JPEG frames; it must exist.

    Returns:
        The number of frames written.
    """
    subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(clip),
            "-fps_mode",
            "passthrough",
            "-start_number",
            "0",
            "-q:v",
            "2",
            str(folder / "%05d.jpg"),
        ],
        check=True,
    )
    return len(list(folder.glob("*.jpg")))


def write_mask_video(
    masks: dict[int, NDArray[Any]], count: int, width: int, height: int, fps: Fraction, out: Path
) -> None:
    """Write the masks as a grayscale libx264 video. Frames without a mask are black.

    Args:
        masks: Frame index to ``(height, width)`` uint8 mask.
        count: Total frames of the clip, mask or not.
        width: Frame width in pixels.
        height: Frame height in pixels.
        fps: Frame rate to encode at.
        out: Mask video to write.

    Raises:
        RuntimeError: When the ffmpeg encode fails.
    """
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-s",
        f"{width}x{height}",
        "-r",
        f"{fps.numerator}/{fps.denominator}",
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-crf",
        "10",
        "-pix_fmt",
        "yuv420p",
        "-color_range",
        "pc",
        str(out),
    ]
    blank = np.zeros((height, width), dtype=np.uint8)
    process = subprocess.Popen(command, stdin=subprocess.PIPE)
    if process.stdin is None:
        msg = "ffmpeg did not open a pipe"
        raise RuntimeError(msg)
    for index in range(count):
        process.stdin.write(masks.get(index, blank).tobytes())
    process.stdin.close()
    if process.wait() != 0:
        msg = "ffmpeg failed while writing the mask video"
        raise RuntimeError(msg)


def parse_xy(text: str) -> tuple[float, float]:
    """Parse one X,Y pair.

    Args:
        text: ``X,Y`` in clip pixels.

    Returns:
        The point as ``(x, y)`` floats.

    Raises:
        ValueError: When the text is not exactly two numbers.
    """
    parts = text.split(",")
    if len(parts) != 2:
        msg = f"bad point {text!r}: expected X,Y"
        raise ValueError(msg)
    return float(parts[0]), float(parts[1])


def parse_box(text: str) -> NDArray[Any]:
    """Parse X1,Y1,X2,Y2 into a float32 array.

    Args:
        text: ``X1,Y1,X2,Y2`` in clip pixels.

    Returns:
        The box as a length-4 float32 array.

    Raises:
        ValueError: When the text is not exactly four numbers.
    """
    parts = text.split(",")
    if len(parts) != 4:
        msg = f"bad box {text!r}: expected X1,Y1,X2,Y2"
        raise ValueError(msg)
    return np.array([float(v) for v in parts], dtype=np.float32)


def trim_clip(
    source: Path, out: Path, *, start_frame: int, frame_count: int, fps: float
) -> Path:
    """Cut one cue range out of a clip into its own small file.

    Tracking runs per beat (task P8.10): only the frames a cue needs
    are tracked, so the handler trims each planned range first and
    tracks the trim. Seeking to ``start_frame / fps`` seconds keeps
    the trim frame-exact at the planned boundary.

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


def track_clip(
    clip: Path,
    out: Path,
    *,
    points: list[tuple[float, float]],
    box: NDArray[Any] | None,
    frame: int,
    device: str,
    checkpoint_path: Path = CHECKPOINT_PATH,
    sam2_dir: Path = SAM2_DIR,
    config: str = CONFIG,
    log: Callable[[str], None] | None = None,
) -> TrackReport:
    """Track one object through ``clip`` and write its mask video to ``out``.

    The SAM 2 clone in ``sam2_dir`` is added to ``sys.path`` for the lazy
    import, so setup.sh never has to pip-install the clone. Frames are
    extracted as JPEGs because the SAM video predictor reads a folder.

    Args:
        clip: Input video.
        out: Grayscale mask video to write.
        points: Positive click points in clip pixels.
        box: Optional prompt box as ``[x1, y1, x2, y2]``.
        frame: Frame index holding the clicks or box.
        device: ``cuda`` or ``cpu``.
        checkpoint_path: SAM 2.1 checkpoint to load.
        sam2_dir: Pinned SAM 2 clone folder.
        config: SAM 2 predictor config inside the clone (the engine's).
        log: Progress sink for human lines. Defaults to ``print``.

    Returns:
        The clip frame count, propagation seconds, device used, and how
        many frames came back without a mask.

    Raises:
        ImportError: When the ``ml`` extra or the SAM 2 clone is missing.
        RuntimeError: When ffmpeg fails or the frame is outside the clip.
    """
    emit = log if log is not None else print
    sys.path.insert(0, str(sam2_dir))
    import torch
    from sam2.build_sam import build_sam2_video_predictor  # type: ignore[import-not-found]  # reason: SAM 2 clone is added to sys.path at runtime

    width, height, fps = probe(clip)
    predictor: Any = build_sam2_video_predictor(config, str(checkpoint_path), device=device)
    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()

    masks: dict[int, NDArray[Any]] = {}
    processed = 0
    elapsed = 0.0
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        count = extract_frames(clip, folder)
        if not 0 <= frame < count:
            msg = f"prompt frame {frame} is outside the video (0 to {count - 1})"
            raise RuntimeError(msg)

        directions = [False, True] if frame > 0 else [False]
        if device == "cuda":
            context = torch.autocast("cuda", dtype=torch.bfloat16)
        else:
            # No autocast on the CPU: plain float32 keeps the precision the
            # README promises (P8.03), instead of silent bfloat16 rounding.
            context = nullcontext()
        with torch.inference_mode(), context:
            # offload_video_to_cpu keeps the 1024 px frame tensors in RAM, not VRAM.
            state = predictor.init_state(
                str(folder), offload_video_to_cpu=True, offload_state_to_cpu=True
            )
            points_array = (
                np.array(points, dtype=np.float32) if points else None
            )
            labels_array = np.ones(len(points), dtype=np.int32) if points else None
            predictor.add_new_points_or_box(
                state,
                frame_idx=frame,
                obj_id=1,
                points=points_array,
                labels=labels_array,
                box=box,
            )
            if device == "cuda":
                torch.cuda.synchronize()
            started = time.perf_counter()
            for reverse in directions:
                for frame_idx, _obj_ids, logits in predictor.propagate_in_video(
                    state, start_frame_idx=frame, reverse=reverse
                ):
                    mask = (logits[0, 0] > 0.0).to(torch.uint8).cpu().numpy() * 255
                    masks[frame_idx] = mask
                    processed += 1
            if device == "cuda":
                torch.cuda.synchronize()
            elapsed = time.perf_counter() - started

    write_mask_video(masks, count, width, height, fps, out)
    empty = sum(1 for index in range(count) if index not in masks or not masks[index].any())
    emit(
        f"tracked_frames={processed} frames_without_mask={empty} "
        f"propagate_seconds={elapsed:.1f}"
    )
    return TrackReport(
        frames=count, seconds=elapsed, device=device, frames_without_mask=empty
    )


def main(argv: list[str] | None = None) -> int:
    """CLI entry point: ``segment <clip> <mask> --point X,Y [--box ...]``.

    Args:
        argv: Arguments without the program name. Defaults to sys.argv.

    Returns:
        0 on success, 1 when tracking could not run.
    """
    parser = argparse.ArgumentParser(
        description="Track one object with SAM 2.1 from click points and/or a box."
    )
    parser.add_argument("clip", type=Path, help="input video")
    parser.add_argument("out", type=Path, help="output grayscale mask video")
    parser.add_argument(
        "--point",
        action="append",
        default=[],
        help="positive click as X,Y in source pixels (repeatable)",
    )
    parser.add_argument(
        "--box", help="box as X1,Y1,X2,Y2 in source pixels (top left, bottom right)"
    )
    parser.add_argument(
        "--frame", type=int, default=0, help="frame index that holds the click or box (default 0)"
    )
    parser.add_argument(
        "--device",
        choices=["auto", "cuda", "cpu"],
        default="auto",
        help="device to run on (default auto)",
    )
    parser.add_argument(
        "--engine",
        choices=sorted(SAM_ENGINES),
        default="sam21-tiny",
        help="SAM 2.1 engine to run (default sam21-tiny, the CPU engine)",
    )
    args = parser.parse_args(argv)

    try:
        points = [parse_xy(point) for point in args.point]
        box = parse_box(args.box) if args.box is not None else None
    except ValueError as error:
        print(f"segment: {error}", file=sys.stderr)
        return 1
    if not points and box is None:
        print("segment: give at least one --point X,Y or a --box X1,Y1,X2,Y2", file=sys.stderr)
        return 1

    device = args.device
    if device == "auto":
        try:
            import torch

            device = "cuda" if torch.cuda.is_available() else "cpu"
        except (ImportError, OSError, RuntimeError):
            device = "cpu"

    engine = SAM_ENGINES[args.engine]
    try:
        report = track_clip(
            args.clip,
            args.out,
            points=points,
            box=box,
            frame=args.frame,
            device=device,
            checkpoint_path=engine.checkpoint_path,
            config=engine.config,
        )
    except (ImportError, RuntimeError) as error:
        print(f"segment: {error}", file=sys.stderr)
        return 1
    print(f"input={args.clip} frames={report.frames} device={report.device}")
    print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
