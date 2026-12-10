#!/usr/bin/env python3
"""Track one object through a clip with Meta SAM 2.1, from positive click points and/or a box.

Usage (from this folder, under the GPU lock):
    flock ~/.cache/sina-tools/gpu.lock uv run python segment.py <clip.mp4> <out_mask.mp4> --point X,Y [--point X,Y ...] [--box X1,Y1,X2,Y2] [--frame N]

At least one of --point or --box is required. --point is repeatable; every point is a positive click (label 1).
--box is one box, top left corner then bottom right corner, in pixels.

Examples:
    --point 1024,2219                                   one point
    --point 1024,2219 --point 1197,1094 --point 513,2668  several points
    --box 0,650,1920,2950 --point 1024,2219 --point 1197,1094 --point 513,2668  box plus points

X,Y are pixel coordinates in the clip's own frame (top left is 0,0). N is the frame that holds the
click or box (default 0). The output is a grayscale mask video: white is the tracked object, black is not.
The masks run forward from frame N to the end, and backward from N to the start when N > 0.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
import time
from fractions import Fraction
from pathlib import Path

import numpy as np
import torch
from sam2.build_sam import build_sam2_video_predictor

CACHE = Path.home() / ".cache" / "sina-tools" / "segment"
CHECKPOINT = CACHE / "checkpoints" / "sam2.1_hiera_large.pt"
CONFIG = "configs/sam2.1/sam2.1_hiera_l.yaml"
MIB = 2**20


def probe(clip: Path) -> tuple[int, int, Fraction]:
    """Return width, height and frame rate of the first video stream."""
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height,r_frame_rate",
            "-of", "csv=p=0", str(clip),
        ],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    width, height, rate = out.split(",")
    return int(width), int(height), Fraction(rate)


def extract_frames(clip: Path, folder: Path) -> int:
    """Write every frame as JPEG 00000.jpg, 00001.jpg, ... (the SAM 2 video predictor reads a folder)."""
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(clip),
            "-fps_mode", "passthrough", "-start_number", "0", "-q:v", "2",
            str(folder / "%05d.jpg"),
        ],
        check=True,
    )
    return len(list(folder.glob("*.jpg")))


def write_mask_video(masks: dict[int, np.ndarray], count: int, w: int, h: int, fps: Fraction, out: Path) -> None:
    """Write the masks as a grayscale libx264 video. Frames without a mask are black."""
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{w}x{h}",
        "-r", f"{fps.numerator}/{fps.denominator}", "-i", "-",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-color_range", "pc",
        str(out),
    ]
    blank = np.zeros((h, w), dtype=np.uint8)
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    for i in range(count):
        proc.stdin.write(masks.get(i, blank).tobytes())
    proc.stdin.close()
    if proc.wait() != 0:
        sys.exit("ffmpeg failed while writing the mask video")


def parse_xy(text: str) -> tuple[float, float]:
    """Parse one X,Y pair."""
    parts = text.split(",")
    if len(parts) != 2:
        sys.exit(f"bad point {text!r}: expected X,Y")
    return float(parts[0]), float(parts[1])


def parse_box(text: str) -> np.ndarray:
    """Parse X1,Y1,X2,Y2 into a float32 array."""
    parts = text.split(",")
    if len(parts) != 4:
        sys.exit(f"bad box {text!r}: expected X1,Y1,X2,Y2")
    return np.array([float(v) for v in parts], dtype=np.float32)


def main() -> None:
    parser = argparse.ArgumentParser(description="Track one object with SAM 2.1 from click points and/or a box.")
    parser.add_argument("clip", type=Path, help="input video")
    parser.add_argument("out", type=Path, help="output grayscale mask video")
    parser.add_argument(
        "--point", action="append", default=[], help="positive click as X,Y in clip pixels (repeatable)"
    )
    parser.add_argument("--box", help="box as X1,Y1,X2,Y2 in clip pixels (top left, bottom right)")
    parser.add_argument("--frame", type=int, default=0, help="frame index that holds the click or box (default 0)")
    args = parser.parse_args()

    if not args.point and args.box is None:
        sys.exit("give at least one --point X,Y or a --box X1,Y1,X2,Y2")
    if not torch.cuda.is_available():
        sys.exit("CUDA is not available")
    if not CHECKPOINT.exists():
        sys.exit(f"missing checkpoint {CHECKPOINT}: run setup.sh first")
    points = [parse_xy(p) for p in args.point]
    box = parse_box(args.box) if args.box is not None else None
    points_arr = np.array(points, dtype=np.float32) if points else None
    labels_arr = np.ones(len(points), dtype=np.int32) if points else None

    width, height, fps = probe(args.clip)
    predictor = build_sam2_video_predictor(CONFIG, str(CHECKPOINT), device="cuda")
    torch.cuda.reset_peak_memory_stats()

    masks: dict[int, np.ndarray] = {}
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        count = extract_frames(args.clip, folder)
        if not 0 <= args.frame < count:
            sys.exit(f"--frame {args.frame} is outside the clip (0 to {count - 1})")

        directions = [False, True] if args.frame > 0 else [False]
        processed = 0
        with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
            # offload_video_to_cpu keeps the 1024 px frame tensors in RAM, not VRAM (16 GB card, shared).
            state = predictor.init_state(
                str(folder), offload_video_to_cpu=True, offload_state_to_cpu=True
            )
            predictor.add_new_points_or_box(
                state,
                frame_idx=args.frame,
                obj_id=1,
                points=points_arr,
                labels=labels_arr,
                box=box,
            )
            torch.cuda.synchronize()
            started = time.perf_counter()
            for reverse in directions:
                for frame_idx, _obj_ids, logits in predictor.propagate_in_video(
                    state, start_frame_idx=args.frame, reverse=reverse
                ):
                    mask = (logits[0, 0] > 0.0).to(torch.uint8).cpu().numpy() * 255
                    masks[frame_idx] = mask
                    processed += 1
            torch.cuda.synchronize()
            elapsed = time.perf_counter() - started

    write_mask_video(masks, count, width, height, fps, args.out)

    empty = sum(1 for i in range(count) if i not in masks or not masks[i].any())
    peak_mib = torch.cuda.max_memory_allocated() / MIB
    ms_per_frame = 1000.0 * elapsed / max(processed, 1)
    print(f"clip={args.clip} frames={count} size={width}x{height} fps={fps}")
    prompts = [f"point({x:g},{y:g})" for x, y in points]
    if box is not None:
        prompts.append(f"box({box[0]:g},{box[1]:g},{box[2]:g},{box[3]:g})")
    print(f"prompts={' '.join(prompts)} at frame {args.frame}")
    print(f"tracked_frames={processed} frames_without_mask={empty}")
    print(f"ms_per_frame={ms_per_frame:.1f} propagate_seconds={elapsed:.1f}")
    print(f"peak_vram_mib={peak_mib:.0f} (torch allocated, model included)")
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
