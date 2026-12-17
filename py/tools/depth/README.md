# depth

Monocular video depth for 2.5D parallax. It runs Video Depth Anything (github.com/DepthAnything/Video-Depth-Anything)
on the GPU and writes a depth video with the same frame count and frame rate as the source, plus the decoded source
at the same size, so the two line up frame for frame.

## Licence

Only the **Small** model is used (`video_depth_anything_vits.pth`, 28.4M parameters).

- Code: Apache-2.0 (upstream LICENSE).
- Weights: Apache-2.0 on the Hugging Face model card (`depth-anything/Video-Depth-Anything-Small`). `setup.sh` reads the licence field from the Hugging Face API and stops if it is not `apache-2.0`.
- Base and Large models are non-commercial. They are not fetched and not wired in. Do not add them to this tool.

## The pieces

- `setup.sh`: clones upstream at the pinned commit into `~/.cache/cutwright/models/depth/vda`, checks the Small licence, downloads the checkpoint into `~/.cache/cutwright/models/depth/checkpoints` and checks its pinned SHA-256, links that folder into the clone, then syncs the `ml` extra here. In Cutwright the bridge operation `depth` runs the same clone as a subprocess.
- `run.sh`: runs the upstream `run.py` with `--encoder vits --input_size 518` (fp16 by default). Extra flags go to `run.py` unchanged.
- `pyproject.toml`: the Python env (Python 3.12, torch 2.14.1 and torchvision 0.29.1 from the CUDA 12.6 index, as in `matte`).

## Setup (inside WSL, once)

Needs `nvidia-smi`, `ffmpeg` on PATH and [uv](https://docs.astral.sh/uv/). About 116 MB of checkpoint, plus torch.

```bash
bash py/tools/depth/setup.sh
```

## Use

Always under the shared GPU lock:

```bash
flock ~/.cache/cutwright/gpu.lock bash py/tools/depth/run.sh <input.mp4> <output_dir> [--max_res 1920] [--grayscale]
```

Output in `<output_dir>`, named after the input:

- `<name>_src.mp4`: the decoded source, at the size `run.py` reads it (capped by `--max_res`).
- `<name>_vis.mp4`: the depth video, inferno colour map. Brighter means closer.
- With `--grayscale`: the same `<name>_vis.mp4` in grayscale, so use a separate output folder.

Useful flags from upstream: `--max_res` (default 1280: the long side is capped at this value), `--max_len`,
`--target_fps`, `--fp32`, `--save_npz`. The default `--max_res 1280` shrinks a 1920x3414 portrait clip to 720x1280 (not tested here).

## Dropped and changed pins

Upstream `requirements.txt` is not used as is. It pins numpy 1.24, torch 2.1.1, torchvision 0.16.1, xformers 0.0.23,
decord and OpenEXR 3.3.1, which predate Python 3.12 or conflict with torch 2.14.1. The run path falls back to cv2
without decord, and xformers is optional. OpenEXR is only for `--save_exr`, which is not used.

Two pins were added on top of the upstream list:

- `setuptools<81`: `imageio-ffmpeg` 0.4.7 imports `pkg_resources`, which setuptools 81 removed. Without the cap, writing the video fails.
- `matplotlib>=3.8,<3.9`: upstream `utils/dc_utils.py` calls `cm.get_cmap`, which matplotlib 3.9 removed (from the matplotlib release notes; 3.9 was not tried here). The cap keeps the call working; 3.8.4 is installed.

## Measured

RTX 4070 Ti SUPER, 10 s clip (300 frames, 30 fps, 1920x3414 portrait), `--max_res 1920`, Small model, fp16.
Output 1080x1920, 300 frames, 30 fps. Details in [the test record](../../../../notes/records/2026-11-22-depth-vda-small-test.md).

- Wall time for the whole run: 42.6 s (colour), 35.0 s (grayscale).
- Model loop: about 20 s for 300 frames (about 15 fps).
- VRAM for the whole GPU (nvidia-smi, 1 s samples): 1363 MiB before the run, 13483 MiB peak during it.
  The peak includes the other processes on the card and PyTorch's cached memory, so treat it as an upper bound.

## On CPU

Depth runs on the CPU by default: `torch`/`torchvision` come from the PyTorch CPU
index, so `uv sync --extra ml` pulls no CUDA wheels, and the model runs in float32
(P8.03). `CUDA_VISIBLE_DEVICES` is hidden when `--device cpu`.
