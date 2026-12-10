"""BiRefNet-matting (ZhengPeng7/BiRefNet-matting, MIT) for one video clip.

The tool writes a grayscale alpha video (white is the person) at the
source size and frame rate. Model weights and the remote model code live
in ``~/.cache/cutroom/models/mattehq``, never in the repo, and are
downloaded on first use with a pinned revision and a SHA-256 check on
``model.safetensors``.

Heavy imports (torch, transformers, opencv) stay inside the functions
that need them, so importing this module never loads the ML stack.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import Callable

__all__ = [
    "DEFAULT_MODELS_DIR",
    "MODEL_ID",
    "MODEL_REVISION",
    "MODEL_SHA256",
    "MatteRunReport",
    "MatteWeightsError",
    "ProbeResult",
    "ensure_model_weights",
    "main",
    "probe",
    "resolve_cli_device",
    "run_matte",
    "sha256_file",
]

MODEL_ID: str = "ZhengPeng7/BiRefNet-matting"
"""Hugging Face model repository holding the BiRefNet-matting weights."""

MODEL_REVISION: str = "eccde0a8cbdce7ac5fecfeb06340fe7b949e85d9"
"""Pinned snapshot revision downloaded on first use (the Studio cache snapshot)."""

MODEL_SHA256: str = "a9875de5b1e6c8eb5fdaa8c727a82927ce442cdc87ba3abee6a77e6fa46c25bb"
"""SHA-256 of ``model.safetensors`` at the pinned revision (HF LFS hash)."""

DEFAULT_MODELS_DIR: Path = Path.home() / ".cache" / "cutroom" / "models" / "mattehq"
"""First-use download cache for the BiRefNet weights and remote model code."""

SIZE: int = 1024
"""Square input size the BiRefNet-matting preprocess resizes every frame to."""

_SHA256_CHUNK_BYTES: int = 1024 * 1024
"""Read size while hashing a weights file, so 885 MB never sits in RAM."""


class MatteWeightsError(RuntimeError):
    """The BiRefNet weights are missing, corrupt, or fail their SHA-256 check."""


@dataclass(frozen=True)
class ProbeResult:
    """Size, frame rate, and frame count of the first video stream.

    Attributes:
        width: Display width in pixels, rotation applied.
        height: Display height in pixels, rotation applied.
        fps: Frame rate as an exact fraction.
        frame_count: Frame count when the container states one, else None.
    """

    width: int
    height: int
    fps: Fraction
    frame_count: int | None


@dataclass(frozen=True)
class MatteRunReport:
    """What one matte run produced and how fast it ran.

    Attributes:
        frames: Frames written to the alpha video.
        seconds: Wall seconds of the matting loop.
        device: Device the model actually ran on, ``cuda`` or ``cpu``.
    """

    frames: int
    seconds: float
    device: str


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


def _cached_weights_candidates(cache_dir: Path) -> list[Path]:
    """List cached ``model.safetensors`` files across snapshot revisions.

    Args:
        cache_dir: Hugging Face cache directory for this model.

    Returns:
        Every cached weights path, sorted for a deterministic pick.
    """
    snapshots = cache_dir / "models--ZhengPeng7--BiRefNet-matting" / "snapshots"
    if not snapshots.is_dir():
        return []
    return sorted(snapshots.glob("*/model.safetensors"))


def ensure_model_weights(
    cache_dir: Path,
    *,
    expected_sha256: str = MODEL_SHA256,
    snapshot: Callable[..., Any] | None = None,
) -> Path:
    """Return the BiRefNet weights file, downloading it on first use.

    A cached file whose SHA-256 matches ``expected_sha256`` is returned
    without any network work. Otherwise the pinned revision is downloaded
    into ``cache_dir`` and the hash is verified before use, so a corrupt
    or partial download never reaches the model.

    Args:
        cache_dir: Hugging Face cache directory to download into.
        expected_sha256: SHA-256 the weights file must match.
        snapshot: Download callable with the ``snapshot_download``
            signature, injectable for tests. Defaults to the lazy
            ``huggingface_hub`` import.

    Returns:
        Path of the verified ``model.safetensors``.

    Raises:
        MatteWeightsError: When the downloaded file fails the SHA-256 check.
        ImportError: When the ``ml`` extra (huggingface_hub) is not installed.
    """
    for candidate in _cached_weights_candidates(cache_dir):
        if sha256_file(candidate) == expected_sha256:
            return candidate

    if snapshot is None:
        # Plain HTTP downloads: the Xet transfer stalled mid-file on the
        # run machine (Studio mattehq setup note), so disable it.
        os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
        from huggingface_hub import snapshot_download  # type: ignore[import-not-found]

        snapshot = snapshot_download
    downloaded = Path(
        str(snapshot(MODEL_ID, revision=MODEL_REVISION, cache_dir=str(cache_dir)))
    )
    weights_path = downloaded / "model.safetensors"
    if not weights_path.is_file():
        candidates = _cached_weights_candidates(cache_dir)
        if not candidates:
            msg = f"downloaded BiRefNet snapshot has no model.safetensors under {downloaded}"
            raise MatteWeightsError(msg)
        weights_path = candidates[-1]
    got = sha256_file(weights_path)
    if got != expected_sha256:
        msg = (
            f"SHA-256 mismatch for BiRefNet model.safetensors: "
            f"got {got}, want {expected_sha256}. Refusing to load corrupt weights."
        )
        raise MatteWeightsError(msg)
    return weights_path


def probe(source: Path) -> ProbeResult:
    """Read size, frame rate, and frame count of the first video stream.

    Args:
        source: Video file to probe with ffprobe.

    Returns:
        The display size (rotation applied), exact frame rate, and the
        frame count when the container states one.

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
        "stream=width,height,r_frame_rate,nb_frames,duration:stream_side_data=rotation",
        "-of",
        "json",
        str(source),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        msg = f"ffprobe failed to read {source}: {result.stderr.strip()}"
        raise RuntimeError(msg)
    streams: list[dict[str, Any]] = json.loads(result.stdout)["streams"]
    if not streams:
        msg = f"no video stream found in {source}"
        raise RuntimeError(msg)
    stream = streams[0]
    rotation = 0
    for side in stream.get("side_data_list", []):
        if "rotation" in side:
            rotation = abs(int(side["rotation"])) % 360
    width, height = int(stream["width"]), int(stream["height"])
    if rotation in (90, 270):
        # ffmpeg autorotates on decode, so the display size is swapped.
        width, height = height, width
    rate = Fraction(stream["r_frame_rate"])
    fps = rate if rate.denominator != 0 else Fraction(30, 1)
    frame_count: int | None = None
    raw_frames = str(stream.get("nb_frames", ""))
    if raw_frames.isdigit():
        frame_count = int(raw_frames)
    elif stream.get("duration") is not None:
        frame_count = round(float(stream["duration"]) * float(fps))
    return ProbeResult(width=width, height=height, fps=fps, frame_count=frame_count)


def _load_model(weights_path: Path, device: str) -> Any:
    """Load BiRefNet-matting from the pinned snapshot onto ``device``.

    Args:
        weights_path: Verified weights file; its snapshot folder also
            holds the remote model code transformers needs.
        device: ``cuda`` or ``cpu``.

    Returns:
        The loaded model, in eval mode, half precision on the GPU.

    Raises:
        ImportError: When the ``ml`` extra is not installed.
    """
    from transformers import AutoModelForImageSegmentation  # type: ignore[import-not-found]

    snapshot_dir = str(weights_path.parent)
    model: Any = AutoModelForImageSegmentation.from_pretrained(
        snapshot_dir,
        trust_remote_code=True,
    )
    model = model.eval()
    return model.cuda().half() if device == "cuda" else model.float()


def _preprocess(rgb: Any, device: str) -> Any:
    """Resize and normalize one RGB frame into a BiRefNet input tensor.

    Args:
        rgb: ``(height, width, 3)`` uint8 frame.
        device: ``cuda`` or ``cpu``.

    Returns:
        A ``[1, 3, SIZE, SIZE]`` tensor on the device, half precision on
        the GPU and float32 on the CPU.

    Raises:
        ImportError: When the ``ml`` extra is not installed.
    """
    import cv2  # type: ignore[import-not-found]
    import numpy as np
    import torch  # type: ignore[import-not-found]

    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    small = cv2.resize(rgb, (SIZE, SIZE), interpolation=cv2.INTER_LINEAR)
    normalized = (small.astype(np.float32) / 255.0 - mean) / std
    tensor = torch.from_numpy(normalized).permute(2, 0, 1).unsqueeze(0)
    if device == "cuda":
        return tensor.cuda().half()
    return tensor.float()


def resolve_cli_device(requested: str, allow_cpu_fallback: bool) -> str:
    """Resolve a CLI device name to the device the model will run on.

    Args:
        requested: ``auto``, ``cuda``, or ``cpu`` from the command line.
        allow_cpu_fallback: Run on the CPU when CUDA was requested but no
            GPU is available.

    Returns:
        ``cuda`` or ``cpu``.

    Raises:
        RuntimeError: When CUDA was requested, no GPU is available, and
            the CPU fallback is refused.
    """
    if requested == "cpu":
        return "cpu"
    gpu_available = False
    try:
        import torch

        gpu_available = bool(torch.cuda.is_available())
    except (ImportError, OSError, RuntimeError):
        gpu_available = False
    if requested == "cuda" and not gpu_available and not allow_cpu_fallback:
        msg = "CUDA was requested but no GPU is available; pass --allow-cpu-fallback or use cpu"
        raise RuntimeError(msg)
    return "cuda" if gpu_available else "cpu"


def run_matte(
    source: Path,
    output: Path,
    *,
    device: str,
    start_seconds: float = 0.0,
    duration_seconds: float | None = None,
    models_dir: Path = DEFAULT_MODELS_DIR,
    log: Callable[[str], None] | None = None,
) -> MatteRunReport:
    """Write the grayscale alpha video of ``source`` to ``output``.

    Decodes with ffmpeg, runs BiRefNet frame by frame, and encodes the
    alpha as libx264 at the source size and frame rate, exactly like the
    Studio tool. The output is written by ffmpeg directly; callers that
    need atomicity pass a path inside their tmp folder and move it.

    Args:
        source: Input video.
        output: Alpha video to write.
        device: ``cuda`` or ``cpu``.
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to matte, or None for the rest.
        models_dir: BiRefNet download cache.
        log: Progress sink for human lines. Defaults to ``print``.

    Returns:
        The frames written, loop seconds, and the device used.

    Raises:
        MatteWeightsError: When the weights fail their SHA-256 check.
        ImportError: When the ``ml`` extra is not installed.
        RuntimeError: When ffmpeg fails or no frame is decoded.
    """
    import numpy as np
    import torch
    import torch.nn.functional as functional  # type: ignore[import-not-found]

    emit = log if log is not None else print
    info = probe(source)
    emit(f"source {info.width}x{info.height} @ {float(info.fps):.3f} fps")
    emit("loading BiRefNet-matting")
    weights_path = ensure_model_weights(models_dir)
    model = _load_model(weights_path, device)

    trim = ["-ss", f"{start_seconds}"]
    if duration_seconds is not None:
        trim += ["-t", f"{duration_seconds}"]
    decode_command = [
        "ffmpeg",
        "-v",
        "error",
        *trim,
        "-i",
        str(source),
        "-map",
        "0:v:0",
        "-an",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
    ]
    encode_command = [
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-s",
        f"{info.width}x{info.height}",
        "-r",
        f"{float(info.fps)}",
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
        "-an",
        str(output),
    ]
    output.parent.mkdir(parents=True, exist_ok=True)
    decoder = subprocess.Popen(decode_command, stdout=subprocess.PIPE)
    encoder = subprocess.Popen(encode_command, stdin=subprocess.PIPE)
    if decoder.stdout is None or encoder.stdin is None:
        msg = "ffmpeg did not open its pipes"
        raise RuntimeError(msg)

    frame_bytes = info.width * info.height * 3
    frames = 0
    started: float | None = None
    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()
    try:
        with torch.no_grad():
            while True:
                raw = decoder.stdout.read(frame_bytes)
                if len(raw) < frame_bytes:
                    break
                if started is None:
                    started = time.perf_counter()
                rgb = np.frombuffer(raw, dtype=np.uint8).reshape(info.height, info.width, 3)
                prediction = model(_preprocess(rgb, device))[-1].sigmoid().float()
                alpha = functional.interpolate(
                    prediction, size=(info.height, info.width),
                    mode="bilinear", align_corners=False,
                )
                gray = (
                    alpha[0, 0].clamp(0, 1) * 255.0
                ).round().to(torch.uint8).cpu().numpy()
                encoder.stdin.write(np.ascontiguousarray(gray, dtype=np.uint8).tobytes())
                frames += 1
                if frames % 60 == 0:
                    emit(f"  {frames} frames")
        if device == "cuda":
            torch.cuda.synchronize()
    finally:
        encoder.stdin.close()
        decoder.stdout.close()
        decode_code = decoder.wait()
        encode_code = encoder.wait()

    if decode_code != 0 or encode_code != 0:
        msg = f"ffmpeg failed: decode {decode_code}, encode {encode_code}"
        raise RuntimeError(msg)
    if frames == 0 or started is None:
        msg = "no frames decoded"
        raise RuntimeError(msg)
    elapsed = time.perf_counter() - started
    emit(f"{frames} frames in {elapsed:.2f} s -> {output}")
    return MatteRunReport(frames=frames, seconds=elapsed, device=device)


def main(argv: list[str] | None = None) -> int:
    """CLI entry point: ``mattehq <input> <output> [--start S] [--duration D]``.

    Args:
        argv: Arguments without the program name. Defaults to sys.argv.

    Returns:
        0 on success, 1 when the matte could not be produced.
    """
    parser = argparse.ArgumentParser(
        description="BiRefNet person matting: an alpha video for every input video."
    )
    parser.add_argument("input", help="input video")
    parser.add_argument("output", help="output alpha video")
    parser.add_argument("--start", type=float, default=0.0, help="seconds to skip before the clip")
    parser.add_argument(
        "--duration", type=float, default=None, help="seconds of clip to matte"
    )
    parser.add_argument(
        "--device",
        choices=["auto", "cuda", "cpu"],
        default="auto",
        help="device to run on (default auto)",
    )
    parser.add_argument(
        "--allow-cpu-fallback",
        action="store_true",
        help="run on the CPU when CUDA is requested but unavailable",
    )
    args = parser.parse_args(argv)
    try:
        device = resolve_cli_device(args.device, allow_cpu_fallback=args.allow_cpu_fallback)
        run_matte(
            Path(args.input),
            Path(args.output),
            device=device,
            start_seconds=args.start,
            duration_seconds=args.duration,
        )
    except (ImportError, MatteWeightsError, RuntimeError) as error:
        print(f"mattehq: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
