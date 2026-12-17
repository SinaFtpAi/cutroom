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
    "DEFAULT_KEYFRAME_EVERY",
    "DEFAULT_MODELS_DIR",
    "LITE_INPUT_SIZE",
    "LITE_MODEL_ID",
    "LITE_MODEL_REVISION",
    "LITE_MODEL_SHA256",
    "MODEL_ID",
    "MODEL_REVISION",
    "MODEL_SHA256",
    "MatteRunReport",
    "MatteWeightsError",
    "ProbeResult",
    "ensure_lite_model_weights",
    "ensure_model_weights",
    "gpu_available",
    "main",
    "needs_gpu_probe",
    "probe",
    "resolve_cli_device",
    "resolve_engine_choice",
    "run_matte",
    "run_matte_lite",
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

LITE_MODEL_ID: str = "senty-au/BiRefNet_lite-ONNX-dynamic"
"""Hugging Face repo holding the dynamic-input ONNX export of BiRefNet_lite.

The export holds the unchanged ``ZhengPeng7/BiRefNet_lite`` weights (MIT,
github.com/ZhengPeng7/BiRefNet and the HF model card, checked 2026-12-14)
re-exported with native ONNX DeformConv and dynamic input axes, so the lite
engine can run at 512 px on the CPU. The stock onnx-community export fixes
the input at 1024x1024 and decomposes each deformable convolution into a
lattice that costs several times more CPU time; its export script records
IoU 0.987 against the stock model at 512 px. The runtime below reads the
session's declared input shape, so swapping in the fixed export later is a
constants-only change.
"""

LITE_MODEL_REVISION: str = "173d635935b93839608b9b9039da8d1d212471e9"
"""Pinned snapshot revision of the lite ONNX export (downloaded on first use)."""

LITE_MODEL_SHA256: str = "1e0da42f0fde010e32e938bad388457ecefe35806fde9d923421997861ae9391"
"""SHA-256 of ``onnx/model.onnx`` at the pinned revision (HF LFS hash)."""

LITE_INPUT_SIZE: int = 512
"""Default square lite input in pixels: a quarter of 1024's pixels, so roughly
four times cheaper per computed frame than the full model on the CPU."""

DEFAULT_KEYFRAME_EVERY: int = 3
"""Default lite stride: compute the model every 3rd frame and blend between.

Task P8.07 names 3 as the default; frames after the last keyframe hold the
last computed alpha instead of blending toward a keyframe that never comes.
"""

_IMAGENET_MEAN: tuple[float, float, float] = (0.485, 0.456, 0.406)
"""Per-channel RGB mean both BiRefNet preprocesses normalize with."""

_IMAGENET_STD: tuple[float, float, float] = (0.229, 0.224, 0.225)
"""Per-channel RGB standard deviation both BiRefNet preprocesses divide by."""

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
        engine: Engine that produced the alpha: ``birefnet`` (torch quality
            engine), ``birefnet-lite-onnx`` (CPU lite engine), or ``key``
            (ffmpeg chroma key). Defaults to ``birefnet`` for callers that
            predate the engine choice.
        keyframes: Model invocations of a keyframed engine (lite only);
            0 for per-frame engines, which have no keyframe concept.
    """

    frames: int
    seconds: float
    device: str
    engine: str = "birefnet"
    keyframes: int = 0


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


def _cached_weights_candidates(
    cache_dir: Path, model_folder: str, relative_file: str
) -> list[Path]:
    """List cached weights files across snapshot revisions of one repo.

    Args:
        cache_dir: Hugging Face cache directory for this model.
        model_folder: Cache folder of the repo (``models--org--repo``).
        relative_file: Weights path inside one snapshot, such as
            ``model.safetensors`` or ``onnx/model.onnx``.

    Returns:
        Every cached weights path, sorted for a deterministic pick.
    """
    snapshots = cache_dir / model_folder / "snapshots"
    if not snapshots.is_dir():
        return []
    return sorted(snapshots.glob(f"*/{relative_file}"))


def _ensure_pinned_weights(
    cache_dir: Path,
    *,
    model_id: str,
    revision: str,
    model_folder: str,
    relative_file: str,
    expected_sha256: str,
    label: str,
    snapshot: Callable[..., Any] | None,
) -> Path:
    """Return a pinned-by-revision weights file, verifying its SHA-256.

    A cached file whose SHA-256 matches ``expected_sha256`` is returned
    without any network work. Otherwise the pinned revision is downloaded
    into ``cache_dir`` and the hash is verified before use, so a corrupt
    or partial download never reaches a model.

    Args:
        cache_dir: Hugging Face cache directory to download into.
        model_id: Hugging Face repo id to download.
        revision: Pinned snapshot revision to download.
        model_folder: Cache folder of the repo (``models--org--repo``).
        relative_file: Weights path inside the snapshot.
        expected_sha256: SHA-256 the weights file must match.
        label: Short engine label for error messages.
        snapshot: Download callable with the ``snapshot_download``
            signature, injectable for tests. Defaults to the lazy
            ``huggingface_hub`` import.

    Returns:
        Path of the verified weights file.

    Raises:
        MatteWeightsError: When the downloaded file fails the SHA-256 check.
        ImportError: When the ``ml`` extra (huggingface_hub) is not installed.
    """
    for candidate in _cached_weights_candidates(cache_dir, model_folder, relative_file):
        if sha256_file(candidate) == expected_sha256:
            return candidate

    if snapshot is None:
        # Plain HTTP downloads: the Xet transfer stalled mid-file on the
        # run machine (Studio mattehq setup note), so disable it.
        os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
        from huggingface_hub import snapshot_download

        snapshot = snapshot_download
    downloaded = Path(str(snapshot(model_id, revision=revision, cache_dir=str(cache_dir))))
    weights_path = downloaded / relative_file
    if not weights_path.is_file():
        candidates = _cached_weights_candidates(cache_dir, model_folder, relative_file)
        if not candidates:
            msg = f"downloaded {label} snapshot has no {relative_file} under {downloaded}"
            raise MatteWeightsError(msg)
        weights_path = candidates[-1]
    got = sha256_file(weights_path)
    if got != expected_sha256:
        msg = (
            f"SHA-256 mismatch for {label} {relative_file}: "
            f"got {got}, want {expected_sha256}. Refusing to load corrupt weights."
        )
        raise MatteWeightsError(msg)
    return weights_path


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
    return _ensure_pinned_weights(
        cache_dir,
        model_id=MODEL_ID,
        revision=MODEL_REVISION,
        model_folder="models--ZhengPeng7--BiRefNet-matting",
        relative_file="model.safetensors",
        expected_sha256=expected_sha256,
        label="BiRefNet",
        snapshot=snapshot,
    )


def ensure_lite_model_weights(
    cache_dir: Path,
    *,
    expected_sha256: str = LITE_MODEL_SHA256,
    snapshot: Callable[..., Any] | None = None,
) -> Path:
    """Return the BiRefNet_lite ONNX weights file, downloading on first use.

    Same cache-and-verify contract as ``ensure_model_weights``: a cached
    ``onnx/model.onnx`` matching ``expected_sha256`` returns without network
    work; otherwise the pinned revision downloads and verifies first.

    Args:
        cache_dir: Hugging Face cache directory to download into.
        expected_sha256: SHA-256 the weights file must match.
        snapshot: Download callable with the ``snapshot_download``
            signature, injectable for tests. Defaults to the lazy
            ``huggingface_hub`` import.

    Returns:
        Path of the verified ``onnx/model.onnx``.

    Raises:
        MatteWeightsError: When the downloaded file fails the SHA-256 check.
        ImportError: When the ``ml`` extra (huggingface_hub) is not installed.
    """
    return _ensure_pinned_weights(
        cache_dir,
        model_id=LITE_MODEL_ID,
        revision=LITE_MODEL_REVISION,
        model_folder="models--senty-au--BiRefNet_lite-ONNX-dynamic",
        relative_file="onnx/model.onnx",
        expected_sha256=expected_sha256,
        label="BiRefNet lite ONNX",
        snapshot=snapshot,
    )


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
    from transformers import AutoModelForImageSegmentation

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
    import cv2
    import numpy as np
    import torch

    mean = np.array(_IMAGENET_MEAN, dtype=np.float32)
    std = np.array(_IMAGENET_STD, dtype=np.float32)
    small = cv2.resize(rgb, (SIZE, SIZE), interpolation=cv2.INTER_LINEAR)
    normalized = (small.astype(np.float32) / 255.0 - mean) / std
    tensor = torch.from_numpy(normalized).permute(2, 0, 1).unsqueeze(0)
    if device == "cuda":
        return tensor.cuda().half()
    return tensor.float()


def gpu_available() -> bool:
    """Report whether torch sees a CUDA GPU, importing torch only here.

    Returns:
        True when at least one CUDA device is usable, False when torch is
        missing or no GPU answers. Callers must not call this when
        ``needs_gpu_probe`` is false: the lite and key engines and explicit
        ``cpu`` runs never probe the GPU, because importing torch is heavy
        and the key engine needs only ffmpeg.
    """
    try:
        import torch

        return bool(torch.cuda.is_available())
    except (ImportError, OSError, RuntimeError):
        return False


def needs_gpu_probe(engine: str, device: str) -> bool:
    """Say whether resolving an engine and device needs a GPU probe.

    Probing imports torch (see ``gpu_available``), so it may run only when
    ``resolve_engine_choice`` will actually read the ``has_gpu`` answer:
    engine ``auto`` or ``birefnet`` with a device other than ``cpu``. The
    lite and key engines always run on the CPU, and an explicit ``cpu``
    device always runs on the CPU, whatever GPU the machine has.

    Args:
        engine: ``auto``, ``birefnet-lite-onnx``, ``birefnet``, or ``key``.
        device: ``auto``, ``cuda``, or ``cpu``.

    Returns:
        True when the caller must probe the GPU before resolving, else
        False (and may pass ``has_gpu=False``, which resolution ignores).
    """
    return engine not in ("birefnet-lite-onnx", "key") and device != "cpu"


def resolve_engine_choice(
    engine: str,
    device: str,
    *,
    has_gpu: bool,
    allow_cpu_fallback: bool,
) -> tuple[str, str, str | None]:
    """Resolve a requested engine and device to the pair that will run.

    ``auto`` is the CPU-first default (constitution C9, task P8.07): on a
    machine with a GPU it keeps the full BiRefNet quality engine, without
    one it runs the lite ONNX engine on the CPU. An explicit
    ``birefnet-lite-onnx`` or ``key`` engine always runs on the CPU (the
    lite engine is the CPU engine; the key engine needs no model at all),
    whatever device was requested. An explicit ``birefnet`` engine follows
    the device rules the tool has always had.

    Args:
        engine: ``auto``, ``birefnet-lite-onnx``, ``birefnet``, or ``key``.
        device: ``auto``, ``cuda``, or ``cpu``.
        has_gpu: Whether a CUDA GPU answers on this machine. Callers pass
            False without probing when ``needs_gpu_probe`` is false; the
            branches taken then never read this value.
        allow_cpu_fallback: Run on the CPU when CUDA was requested but no
            GPU is available.

    Returns:
        ``(engine, device, error)`` where error is a plain sentence when a
        ``cuda`` request must stop (no GPU and the fallback refused), else
        None. The device in the error case names what was refused.
    """
    if engine in ("birefnet-lite-onnx", "key"):
        return engine, "cpu", None
    if engine == "birefnet":
        if device == "cpu":
            return "birefnet", "cpu", None
        if device == "cuda":
            if has_gpu:
                return "birefnet", "cuda", None
            if allow_cpu_fallback:
                return "birefnet", "cpu", None
            return "birefnet", "cuda", (
                "CUDA was requested but no GPU is available on this machine."
            )
        return "birefnet", "cuda" if has_gpu else "cpu", None
    # Engine auto: GPU keeps the quality engine, CPU takes the lite default.
    if device == "cuda":
        if has_gpu:
            return "birefnet", "cuda", None
        if allow_cpu_fallback:
            return "birefnet-lite-onnx", "cpu", None
        return "birefnet", "cuda", (
            "CUDA was requested but no GPU is available on this machine."
        )
    if device == "cpu":
        return "birefnet-lite-onnx", "cpu", None
    return ("birefnet", "cuda", None) if has_gpu else ("birefnet-lite-onnx", "cpu", None)


def _trim_args(start_seconds: float, duration_seconds: float | None) -> list[str]:
    """Build the ffmpeg seek/limit args for one clip span.

    Args:
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to read, or None for the rest.

    Returns:
        The ``-ss`` (and optional ``-t``) argument pair.
    """
    trim = ["-ss", f"{start_seconds}"]
    if duration_seconds is not None:
        trim += ["-t", f"{duration_seconds}"]
    return trim


def _decode_command(
    source: Path, start_seconds: float, duration_seconds: float | None
) -> list[str]:
    """Build the ffmpeg command streaming RGB24 frames of one span to stdout.

    Args:
        source: Input video.
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to read, or None for the rest.

    Returns:
        The decode command, shared by the torch and lite engines so both
        read exactly the same frames.
    """
    return [
        "ffmpeg",
        "-v",
        "error",
        *_trim_args(start_seconds, duration_seconds),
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


def _encode_command(info: ProbeResult, output: Path) -> list[str]:
    """Build the ffmpeg command encoding streamed gray alpha frames.

    Args:
        info: Probed source facts (size and frame rate of the output).
        output: Alpha video to write.

    Returns:
        The encode command (libx264, CRF 10, full range), shared by the
        torch and lite engines so both write the same alpha container.
    """
    return [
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
    has_gpu = gpu_available()
    if requested == "cuda" and not has_gpu and not allow_cpu_fallback:
        msg = "CUDA was requested but no GPU is available; pass --allow-cpu-fallback or use cpu"
        raise RuntimeError(msg)
    return "cuda" if has_gpu else "cpu"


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
    import torch.nn.functional as functional

    emit = log if log is not None else print
    info = probe(source)
    emit(f"source {info.width}x{info.height} @ {float(info.fps):.3f} fps")
    emit("loading BiRefNet-matting")
    weights_path = ensure_model_weights(models_dir)
    model = _load_model(weights_path, device)

    decode_command = _decode_command(source, start_seconds, duration_seconds)
    encode_command = _encode_command(info, output)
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
    return MatteRunReport(frames=frames, seconds=elapsed, device=device, engine="birefnet")


def _load_lite_session(weights_path: Path) -> Any:
    """Load the BiRefNet_lite ONNX graph on the CPU execution provider.

    Args:
        weights_path: Verified ``onnx/model.onnx`` file.

    Returns:
        An ONNX Runtime inference session pinned to the CPU provider, so
        the lite engine never contends for the shared GPU lock.

    Raises:
        ImportError: When the ``ml`` extra (onnxruntime) is not installed.
    """
    import onnxruntime as ort

    options = ort.SessionOptions()
    # The lite engine is the CPU engine: every declared thread share is
    # welcome here, and the bridge memory cap bounds the process anyway.
    options.intra_op_num_threads = os.cpu_count() or 1
    return ort.InferenceSession(
        str(weights_path),
        sess_options=options,
        providers=["CPUExecutionProvider"],
    )


def _lite_input_size(session: Any, requested: int) -> int:
    """Return the square input size to feed one session.

    A fixed-shape export (the stock onnx-community file declares 1024)
    dictates its size; a dynamic export takes the requested lite size.

    Args:
        session: Loaded ONNX session (or an injected fake with the same
            ``get_inputs`` surface).
        requested: Requested square input size in pixels.

    Returns:
        The square size to feed that session.
    """
    declared = session.get_inputs()[0].shape
    # Shape entries are ints for fixed axes and strings for dynamic ones.
    height = declared[2] if len(declared) > 2 else None
    width = declared[3] if len(declared) > 3 else None
    if isinstance(height, int) and isinstance(width, int) and height == width:
        return height
    return requested


def _lite_alpha(
    session: Any, rgb: Any, *, input_size: int, refine: bool, info: ProbeResult
) -> Any:
    """Run the lite model on one frame and return its full-size alpha.

    The frame is resized to the square model input and ImageNet-normalized
    exactly like the torch preprocess, the raw scores pass through a
    sigmoid, and the result upscales back to the source size. With
    ``refine`` the upscaled alpha then passes the guided filter against
    the full-size frame so its edge snaps to the image edge.

    Args:
        session: ONNX session (real or an injected fake).
        rgb: ``(height, width, 3)`` uint8 frame.
        input_size: Square model input in pixels.
        refine: Apply the guided-filter refinement after upscaling.
        info: Probed source facts (output size).

    Returns:
        The ``(height, width)`` uint8 alpha at the source size.

    Raises:
        ImportError: When cv2 (the ``ml`` extra) is not installed.
    """
    import cv2
    import numpy as np

    mean = np.array(_IMAGENET_MEAN, dtype=np.float32)
    std = np.array(_IMAGENET_STD, dtype=np.float32)
    small = cv2.resize(rgb, (input_size, input_size), interpolation=cv2.INTER_LINEAR)
    normalized = (small.astype(np.float32) / 255.0 - mean) / std
    tensor = np.ascontiguousarray(
        normalized.transpose(2, 0, 1)[None, :, :, :], dtype=np.float32
    )
    input_name = session.get_inputs()[0].name
    scores = session.run(None, {input_name: tensor})[0]
    # The export returns raw scores [1, 1, S, S]; squeeze to one plane and
    # map through the sigmoid the torch path applies to its last output.
    plane = np.asarray(scores, dtype=np.float32).reshape(scores.shape[-2], scores.shape[-1])
    probability = 1.0 / (1.0 + np.exp(-plane))
    upscaled = cv2.resize(
        probability, (info.width, info.height), interpolation=cv2.INTER_LINEAR
    )
    gray = np.clip(np.rint(upscaled * 255.0), 0, 255).astype(np.uint8)
    if refine:
        from mattehq.guided import guided_filter_refine

        gray = guided_filter_refine(gray, rgb)
    return gray


def run_matte_lite(
    source: Path,
    output: Path,
    *,
    keyframe_every: int = DEFAULT_KEYFRAME_EVERY,
    input_size: int = LITE_INPUT_SIZE,
    refine: bool = True,
    start_seconds: float = 0.0,
    duration_seconds: float | None = None,
    models_dir: Path = DEFAULT_MODELS_DIR,
    log: Callable[[str], None] | None = None,
    lite_session: Any | None = None,
) -> MatteRunReport:
    """Write the alpha video of ``source`` with BiRefNet_lite on the CPU.

    The model runs at ``input_size`` px on every ``keyframe_every``-th
    frame only. Skipped frames blend linearly between the neighbouring
    keyframe alphas (see ``mattehq.alphablend``); frames after the last
    keyframe hold that alpha. Decoded frames are still read in order, so
    at most ``keyframe_every - 1`` blended frames wait for the next
    keyframe before they are written, never reordered.

    Args:
        source: Input video.
        output: Alpha video to write (same container as ``run_matte``).
        keyframe_every: Compute the model every Nth frame (at least 1).
        input_size: Square model input in pixels; the dynamic export needs
            a multiple of 64. A fixed-shape session overrides it.
        refine: Guided-filter refinement of the upscaled alpha.
        start_seconds: Seconds to skip before the clip.
        duration_seconds: Seconds of clip to matte, or None for the rest.
        models_dir: Lite weights download cache.
        log: Progress sink for human lines. Defaults to ``print``.
        lite_session: Injected ONNX session for tests; when given, the
            weights download and session load are skipped entirely.

    Returns:
        Frames written, keyframes computed, loop seconds, device ``cpu``.

    Raises:
        MatteWeightsError: When the weights fail their SHA-256 check.
        ImportError: When the ``ml`` extra is not installed.
        RuntimeError: When ffmpeg fails or no frame is decoded.
        ValueError: When ``keyframe_every`` or ``input_size`` is invalid.
    """
    import numpy as np

    from mattehq.alphablend import blend_frame

    if keyframe_every < 1:
        msg = f"keyframe_every must be at least 1, got {keyframe_every}"
        raise ValueError(msg)
    if input_size <= 0 or input_size % 64 != 0:
        msg = f"input_size must be a positive multiple of 64, got {input_size}"
        raise ValueError(msg)

    emit = log if log is not None else print
    info = probe(source)
    emit(f"source {info.width}x{info.height} @ {float(info.fps):.3f} fps")
    if lite_session is None:
        emit("loading BiRefNet lite ONNX on the CPU")
        weights_path = ensure_lite_model_weights(models_dir)
        session = _load_lite_session(weights_path)
    else:
        session = lite_session
    effective_size = _lite_input_size(session, input_size)
    emit(
        f"lite input {effective_size} px, keyframe every {keyframe_every}, "
        f"refine {'on' if refine else 'off'}"
    )

    decode_command = _decode_command(source, start_seconds, duration_seconds)
    encode_command = _encode_command(info, output)
    output.parent.mkdir(parents=True, exist_ok=True)
    decoder = subprocess.Popen(decode_command, stdout=subprocess.PIPE)
    encoder = subprocess.Popen(encode_command, stdin=subprocess.PIPE)
    if decoder.stdout is None or encoder.stdin is None:
        msg = "ffmpeg did not open its pipes"
        raise RuntimeError(msg)

    frame_bytes = info.width * info.height * 3
    frames = 0
    keyframes = 0
    frame_index = 0
    started: float | None = None
    last_alpha: Any = None
    last_key_index = 0
    pending: list[int] = []
    try:
        while True:
            raw = decoder.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            if started is None:
                started = time.perf_counter()
            rgb = np.frombuffer(raw, dtype=np.uint8).reshape(info.height, info.width, 3)
            if frame_index % keyframe_every == 0:
                # Keyframe: run the model, then flush the skipped frames
                # before it as blends of the two neighbouring alphas.
                gray = _lite_alpha(
                    session,
                    rgb,
                    input_size=effective_size,
                    refine=refine,
                    info=info,
                )
                keyframes += 1
                if last_alpha is not None:
                    span = frame_index - last_key_index
                    for pending_index in pending:
                        fraction = (pending_index - last_key_index) / span
                        blended = blend_frame(last_alpha, gray, fraction)
                        encoder.stdin.write(blended.tobytes())
                        frames += 1
                encoder.stdin.write(np.ascontiguousarray(gray, dtype=np.uint8).tobytes())
                frames += 1
                last_alpha = gray
                last_key_index = frame_index
                pending = []
            else:
                pending.append(frame_index)
            frame_index += 1
            if frame_index % 60 == 0:
                emit(f"  {frame_index} frames decoded")
        # Trailing skipped frames have no following keyframe: hold the last alpha.
        if last_alpha is not None:
            for _pending_index in pending:
                encoder.stdin.write(last_alpha.tobytes())
                frames += 1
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
    emit(f"{frames} frames in {elapsed:.2f} s ({keyframes} keyframes) -> {output}")
    return MatteRunReport(
        frames=frames,
        seconds=elapsed,
        device="cpu",
        engine="birefnet-lite-onnx",
        keyframes=keyframes,
    )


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
    parser.add_argument(
        "--start", type=float, default=0.0, help="seconds to skip before the segment"
    )
    parser.add_argument(
        "--duration", type=float, default=None, help="seconds of segment to matte"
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
    parser.add_argument(
        "--engine",
        choices=["auto", "birefnet-lite-onnx", "birefnet", "key"],
        default="auto",
        help=(
            "matte engine (default auto: birefnet on a GPU, "
            "birefnet-lite-onnx on the CPU; key is the ffmpeg chroma key)"
        ),
    )
    parser.add_argument(
        "--keyframe-every",
        type=int,
        default=DEFAULT_KEYFRAME_EVERY,
        help="lite engine: compute the model every Nth frame (default 3)",
    )
    parser.add_argument(
        "--input-size",
        type=int,
        default=LITE_INPUT_SIZE,
        help="lite engine: square model input in px, multiple of 64 (default 512)",
    )
    parser.add_argument(
        "--no-refine",
        action="store_true",
        help="lite engine: skip the guided-filter edge refinement",
    )
    parser.add_argument(
        "--color",
        default="green",
        help="key engine: green, blue, or 0xRRGGBB backdrop (default green)",
    )
    parser.add_argument(
        "--similarity",
        type=float,
        default=0.3,
        help="key engine: how close to the backdrop colour still clears (default 0.3)",
    )
    parser.add_argument(
        "--blend",
        type=float,
        default=0.1,
        help="key engine: soft edge width at the key (default 0.1)",
    )
    args = parser.parse_args(argv)
    try:
        # Probe the GPU (which imports torch) only when resolution reads
        # the answer; lite/key engines and explicit cpu never probe.
        has_gpu = gpu_available() if needs_gpu_probe(args.engine, args.device) else False
        engine, device, error = resolve_engine_choice(
            args.engine,
            args.device,
            has_gpu=has_gpu,
            allow_cpu_fallback=args.allow_cpu_fallback,
        )
        if error is not None:
            print(f"mattehq: {error}", file=sys.stderr)
            return 1
        if engine == "key":
            from mattehq.keying import run_chroma_key

            run_chroma_key(
                Path(args.input),
                Path(args.output),
                color=args.color,
                similarity=args.similarity,
                blend=args.blend,
                start_seconds=args.start,
                duration_seconds=args.duration,
            )
        elif engine == "birefnet-lite-onnx":
            run_matte_lite(
                Path(args.input),
                Path(args.output),
                keyframe_every=args.keyframe_every,
                input_size=args.input_size,
                refine=not args.no_refine,
                start_seconds=args.start,
                duration_seconds=args.duration,
            )
        else:
            run_matte(
                Path(args.input),
                Path(args.output),
                device=device,
                start_seconds=args.start,
                duration_seconds=args.duration,
            )
    except (ImportError, MatteWeightsError, RuntimeError, ValueError) as error:
        print(f"mattehq: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
