# mattehq

Person matting with BiRefNet-matting (ZhengPeng7/BiRefNet-matting, MIT, github.com/ZhengPeng7/BiRefNet).
It writes a grayscale alpha video (white is the person) at the size and frame rate of the source, the same
output shape as `matte`. Sina picked it over `matte` (RVM) on 2026-11-23, so it is the default matting tool; `matte head` still reads the head from its alpha.

In Cutroom this tool is the bridge operation `matte`
(`python -m mattehq.cutroom_node matte`): the `ml` extra carries the heavy
ML stack, the handler takes the shared GPU lock
(`~/.cache/sina-tools/gpu.lock`) for GPU runs, reports an info finding with
the estimated time for CPU runs, and downloads the weights on first use into
`~/.cache/cutroom/models/mattehq` at a pinned revision with a SHA-256 check
on `model.safetensors` (see `src/mattehq/mattehq.py`).

## Setup

```bash
bash py/tools/mattehq/setup.sh
```

`setup.sh` syncs the `ml` extra and downloads the model into
`~/.cache/cutroom/models/mattehq` (outside the repo). The download sets
`HF_HUB_DISABLE_XET=1` because the Xet transfer stalled on this machine.

## Use

Every GPU command runs under the shared lock:

```bash
flock ~/.cache/sina-tools/gpu.lock uv run mattehq <input_video> <out_alpha.mp4> [--start S] [--duration D] [--device auto|cuda|cpu]
```

## Test result (2026-11-22)

Source MFDA5841.MOV, `--start 60 --duration 10` (300 frames, 2160x3840, 30 fps), RTX 4070 Ti Super.

|                                         | RVM (`matte`)                                 | BiRefNet (`mattehq`)                  |
| --------------------------------------- | --------------------------------------------- | ------------------------------------- |
| ms per frame                            | 48.0 (14.41 s for 300 frames, its own report) | 122.9 (decode and encode included)    |
| peak VRAM                               | 1334 MiB                                      | 1.62 GiB allocated, 2.50 GiB reserved |
| mean abs alpha diff, consecutive frames | 1.163                                         | 1.169                                 |

Both models ran on the same 10 seconds. The RVM input was a copy cut with `-ss 60 -t 10 -crf 12`, so it
carries one extra re-encode that BiRefNet's direct read does not. The flicker figure is the mean absolute
difference between consecutive alpha frames on a 0 to 255 scale, from the luma planes.

Comparison sheets: `notes/tmp/gpu-tests/mattehq/compare_2s.png`, `compare_5s.png`, `compare_8s.png`.
Decision: Sina to judge the sheets.

## On CPU

Mattehq runs on the CPU by default: `torch`/`torchvision` come from the PyTorch CPU
index, so `uv sync --extra ml` pulls no CUDA wheels, and BiRefNet runs in float32
(P8.03). `--device auto` picks the GPU only when one is visible.
