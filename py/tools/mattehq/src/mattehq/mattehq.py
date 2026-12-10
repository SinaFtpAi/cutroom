"""BiRefNet matting (ZhengPeng7/BiRefNet-matting, MIT) for one video clip.

Usage:
    uv run python mattehq.py <input_video> <out_alpha.mp4> [--start S] [--duration D]

Writes a grayscale alpha video (white is the person) at the source size and frame rate.
Weights and the remote model code live in ~/.cache/sina-tools/mattehq/, never in the repo.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from fractions import Fraction
from pathlib import Path

CACHE = Path.home() / ".cache" / "sina-tools" / "mattehq"
HF_CACHE = CACHE / "hf2"
# Xet transfer stalled mid-file on this machine, so plain HTTP is used for the download.
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HOME", str(HF_CACHE))
os.environ.setdefault("HF_MODULES_CACHE", str(HF_CACHE / "modules"))

import cv2  # noqa: E402
import numpy as np  # noqa: E402
import torch  # noqa: E402
import torch.nn.functional as F  # noqa: E402
from transformers import AutoModelForImageSegmentation  # noqa: E402

MODEL_ID = "ZhengPeng7/BiRefNet-matting"
SIZE = 1024
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def probe(src: str) -> dict:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
            "stream=width,height,r_frame_rate:stream_side_data=rotation",
            "-of", "json", src,
        ],
        check=True, capture_output=True, text=True,
    )
    stream = json.loads(out.stdout)["streams"][0]
    rotation = 0
    for side in stream.get("side_data_list", []):
        if "rotation" in side:
            rotation = abs(int(side["rotation"])) % 360
    w, h = int(stream["width"]), int(stream["height"])
    if rotation in (90, 270):
        w, h = h, w  # ffmpeg autorotates on decode, so the display size is swapped
    fps = float(Fraction(stream["r_frame_rate"]))
    return {"width": w, "height": h, "fps": fps}


def load_model() -> torch.nn.Module:
    model = AutoModelForImageSegmentation.from_pretrained(
        MODEL_ID,
        trust_remote_code=True,
        cache_dir=str(HF_CACHE),
    )
    model = model.cuda().eval().half()
    return model


def preprocess(rgb: np.ndarray) -> torch.Tensor:
    small = cv2.resize(rgb, (SIZE, SIZE), interpolation=cv2.INTER_LINEAR)
    x = small.astype(np.float32) / 255.0
    x = (x - MEAN) / STD
    t = torch.from_numpy(x).permute(2, 0, 1).unsqueeze(0)
    return t.cuda().half()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--start", type=float, default=0.0, help="seconds to skip before the clip")
    ap.add_argument("--duration", type=float, default=None, help="seconds of clip to matte")
    args = ap.parse_args()

    info = probe(args.input)
    w, h, fps = info["width"], info["height"], info["fps"]
    print(f"source {w}x{h} @ {fps:.3f} fps (display size, rotation applied)", flush=True)

    trim = ["-ss", f"{args.start}"]
    if args.duration is not None:
        trim += ["-t", f"{args.duration}"]

    dec_cmd = [
        "ffmpeg", "-v", "error", *trim, "-i", args.input,
        "-map", "0:v:0", "-an", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ]
    enc_cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{w}x{h}", "-r", f"{fps}", "-i", "-",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-color_range", "pc",
        "-an", args.output,
    ]

    print("loading BiRefNet-matting", flush=True)
    model = load_model()

    frame_bytes = w * h * 3
    dec = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE)
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)
    assert dec.stdout is not None and enc.stdin is not None

    frames = 0
    t0 = None
    torch.cuda.reset_peak_memory_stats()
    try:
        with torch.no_grad():
            while True:
                raw = dec.stdout.read(frame_bytes)
                if len(raw) < frame_bytes:
                    break
                if t0 is None:
                    t0 = time.perf_counter()
                rgb = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 3)
                x = preprocess(rgb)
                pred = model(x)[-1].sigmoid().float()
                alpha = F.interpolate(pred, size=(h, w), mode="bilinear", align_corners=False)
                gray = (alpha[0, 0].clamp(0, 1) * 255.0).round().to(torch.uint8).cpu().numpy()
                enc.stdin.write(gray.tobytes())
                frames += 1
                if frames % 60 == 0:
                    print(f"  {frames} frames", flush=True)
        torch.cuda.synchronize()
    finally:
        enc.stdin.close()
        dec.stdout.close()
        dec_rc = dec.wait()
        enc_rc = enc.wait()

    if dec_rc != 0 or enc_rc != 0:
        print(f"ffmpeg failed: decode {dec_rc}, encode {enc_rc}", file=sys.stderr)
        return 1
    if frames == 0 or t0 is None:
        print("no frames decoded", file=sys.stderr)
        return 1

    elapsed = time.perf_counter() - t0
    peak_alloc = torch.cuda.max_memory_allocated() / 2**30
    peak_resv = torch.cuda.max_memory_reserved() / 2**30
    print(f"frames processed: {frames}")
    print(f"average ms per frame: {elapsed * 1000 / frames:.1f}")
    print(f"peak VRAM allocated {peak_alloc:.2f} GiB, reserved {peak_resv:.2f} GiB")
    print(f"wrote {args.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
