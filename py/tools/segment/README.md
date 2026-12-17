# segment

Track one object through a clip with a single click point, on the local GPU. It uses Meta SAM 2.1
(hiera large) through its video predictor, and writes a grayscale mask video: white is the object,
black is everything else.

- Licence: SAM 2 is Apache-2.0 (github.com/facebookresearch/sam2). This folder's code is the
  the workspace tooling and follows the repo licence.
- Weights: SAM 2.1 hiera-large, about 0.9 GB, fetched from dl.fbaipublicfiles.com by `setup.sh`.

## Setup

Run once from this folder. It clones SAM 2 at the pinned commit, installs it editable without its
optional CUDA extension, and downloads the checkpoint. Everything lands in
`~/.cache/cutwright/models/segment/` (rebuildable, never in the repo).
In Cutwright the bridge handler adds the clone to `sys.path` at run time, so
no editable pip install of SAM 2 is needed; setup also syncs the `ml` extra.

```bash
bash py/tools/segment/setup.sh
```

Pinned SAM 2 commit: `2b90b9f5ceec907a1c18123530e92e794ad901a4`.

## Use

Click coordinates are pixels in the clip's own frame (0,0 is top left). `--point X,Y` is repeatable
(every point is a positive click), and `--box X1,Y1,X2,Y2` takes one box (top left, bottom right).
At least one of `--point` or `--box` is required. `--frame` is the frame that holds the clicks or box
(default 0). Run under the shared GPU lock:

```bash
# one point
flock ~/.cache/cutwright/gpu.lock uv run segment clip.mp4 person_mask.mp4 --point 1024,2219 --frame 0

# several points (a whole person: chest, face, forearm)
flock ~/.cache/cutwright/gpu.lock uv run segment clip.mp4 person_mask.mp4 --point 1024,2219 --point 1197,1094 --point 513,2668

# box plus points
flock ~/.cache/cutwright/gpu.lock uv run segment clip.mp4 person_mask.mp4 --box 0,650,1920,2950 --point 1024,2219 --point 1197,1094 --point 513,2668
```

The masks run forward from the click frame to the end, and backward to the start when the click is
not on frame 0. Frames without a mask are written black. Output is libx264 `-crf 10`, `yuv420p`,
`-color_range pc`, at the clip's fps and size. The run prints ms per frame, peak VRAM and how many
frames came back without a mask.

## SAM 3 note

SAM 3 (text prompts like "person") needs the maintainer to accept Meta's licence on Hugging Face and log in.
SAM 2.1 needs a click point instead.

## Measured (RTX 4070 Ti Super 16 GB, WSL)

Test clip: 10 s, 1920x3414, 30 fps, 300 frames (`notes/tmp/gpu-tests/clip10.mp4`).

| Track  | Click (x,y) on frame 0            | Ms per frame | Peak VRAM (torch) | Frames without mask |
| ------ | --------------------------------- | ------------ | ----------------- | ------------------- |
| person | 1024,2219 (shirt)                 | 67.3         | 1386 MiB          | 0 of 300            |
| car    | 1400,563 (blue Lego car on shelf) | 66.9         | 1386 MiB          | 0 of 300            |

The run uses `offload_video_to_cpu=True`, so the decoded frames stay in RAM. The `_C` warning at
start is SAM 2's optional CUDA extension, which is skipped by design; tracking is unaffected.

## On CPU

SAM 2.1 runs on the CPU by default: `torch`/`torchvision` come from the PyTorch CPU
index, so `uv sync --extra ml` pulls no CUDA wheels, and the tiny checkpoint runs in
float32 on the CPU (P8.03). `--device auto` picks the GPU only when one is visible.
