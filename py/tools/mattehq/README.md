# mattehq

Person matting with BiRefNet-matting (ZhengPeng7/BiRefNet-matting, MIT, github.com/ZhengPeng7/BiRefNet).
It writes a grayscale alpha video (white is the person) at the size and frame rate of the source, the same
output shape as `matte`. The maintainer picked it over `matte` (RVM) on 2026-11-23, so it is the default matting tool; `matte head` still reads the head from its alpha.

In Cutwright this tool is the bridge operation `matte`
(`python -m mattehq.cutwright_node matte`): the `ml` extra carries the heavy
ML stack, the handler takes the shared GPU lock
(`~/.cache/cutwright/gpu.lock`) for GPU runs, reports an info finding with
the estimated time for CPU runs, and downloads the weights on first use into
`~/.cache/cutwright/models/mattehq` at a pinned revision with a SHA-256 check
on `model.safetensors` (see `src/mattehq/mattehq.py`).

## Engines (task P8.07)

The bridge `engine` param picks one of three engines; all write the same
grayscale alpha video. `auto` (the default) is CPU-first (constitution C9):
the quality engine on a GPU, the lite engine without one.

| Engine               | What it runs                                                                                                                                                                                          | Device                         | Weights                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------ |
| `birefnet`           | BiRefNet-matting via torch/transformers, every frame at 1024 px (the quality engine)                                                                                                                  | cuda or cpu                    | `ZhengPeng7/BiRefNet-matting`, MIT                                 |
| `birefnet-lite-onnx` | BiRefNet_lite via ONNX Runtime at 512 px, model on every 3rd frame (`keyframeEvery`), alpha blended between keyframes with the tail held, then a guided filter against the full-size frame (`refine`) | cpu only                       | dynamic ONNX export of `ZhengPeng7/BiRefNet_lite`, MIT (see below) |
| `key`                | ffmpeg `chromakey` + `despill` + `alphaextract` for solid green/blue/custom backdrops (`keyColor`, `keySimilarity`, `keyBlend`)                                                                       | cpu (ffmpeg only, no ML stack) | none                                                               |

Licences, checked in the upstream repos on 2026-12-14: BiRefNet code and
the `BiRefNet_lite` weights are MIT (github.com/ZhengPeng7/BiRefNet `LICENSE`
and the Hugging Face model card `license: mit`); the pinned dynamic ONNX
export (`senty-au/BiRefNet_lite-ONNX-dynamic`) states the same MIT licence
with unchanged weights and records IoU 0.987 against the stock export at
512 px. OpenCV (guided filter) is Apache-2.0. ffmpeg is called as a
separate program (constitution C6). The lite runtime reads the session's
declared input shape, so the fixed-size stock export can replace the
dynamic file by changing the pinned constants in `src/mattehq/mattehq.py`.

## On CPU

`birefnet-lite-onnx` is the CPU default: no GPU lock, no torch import, one
model call per keyframe at 512 px in float32, decoupled frame reading so a
slow keyframe never stalls decode order. `key` needs only ffmpeg. The full
`birefnet` engine still runs on the CPU when named explicitly (1024 px
fp32, roughly 2.5 s per frame by the planning estimate in
`src/mattehq/cutwright_node.py`).

## Setup

```bash
bash py/tools/mattehq/setup.sh
```

`setup.sh` syncs the `ml` extra (torch stack for `birefnet`, ONNX Runtime
for `birefnet-lite-onnx`) and downloads both models into
`~/.cache/cutwright/models/mattehq` (outside the repo). The download sets
`HF_HUB_DISABLE_XET=1` because the Xet transfer stalled on this machine.

## Use

Every GPU command runs under the shared lock:

```bash
flock ~/.cache/cutwright/gpu.lock uv run mattehq <input_video> <out_alpha.mp4> [--start S] [--duration D] [--device auto|cuda|cpu]
uv run mattehq <input_video> <out_alpha.mp4> --engine birefnet-lite-onnx [--keyframe-every 3] [--input-size 512] [--no-refine]
uv run mattehq <input_video> <out_alpha.mp4> --engine key [--color green] [--similarity 0.3] [--blend 0.1]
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
Decision: the maintainer to judge the sheets.

## On CPU

Mattehq runs on the CPU by default: `torch`/`torchvision` come from the PyTorch CPU
index, so `uv sync --extra ml` pulls no CUDA wheels, and BiRefNet runs in float32
(P8.03). `--device auto` picks the GPU only when one is visible.
