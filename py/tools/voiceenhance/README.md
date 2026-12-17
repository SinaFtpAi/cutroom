# voiceenhance

A GPU speech enhancement test: ClearerVoice-Studio (Alibaba) with the MossFormer2_SE_48K model, run on
one wav file at a time. It sits next to `system/tools/voiceclean/` (DeepFilterNet 3 plus an EQ chain)
as an option. The maintainer picks by ear: keep it only if it clearly beats voiceclean on the same take.
In a compiled plan this tool is off unless the preset names `nodes.voice-enhance.engine`
(task P8.11); when on, it runs on the cut audio after `voice-clean`, never on a raw take.

## Licence

- Code: Apache-2.0, github.com/modelscope/ClearerVoice-Studio (the `clearvoice` package on PyPI).
- Model weights: Apache-2.0 on huggingface.co/alibabasglab/MossFormer2_SE_48K (checked 2026-11-22).

## Setup (inside WSL, once)

Needs [uv](https://docs.astral.sh/uv/) and a CUDA GPU. uv fetches Python 3.12 and the CUDA 12.6 wheels.

```bash
cd system/tools/voiceenhance
uv sync
```

Torch is pinned to 2.11.0, not the 2.14.1 of the matte tool, because the pytorch cu126 index has no
torchaudio newer than 2.11.0 and torchaudio must match torch exactly. This folder has its own venv, so
the two pins do not clash.

The first run downloads the weights (about 0.2 GB) into `~/.cache/cutwright/voiceenhance/checkpoints/`.
The weights stay out of the repo.

## Use

Always run it under the shared GPU lock:

```bash
flock ~/.cache/cutwright/gpu.lock uv run python enhance_voice.py take.wav take-clearvoice.wav
```

The script prints the time taken and the peak VRAM that torch allocated.

## Measured (RTX 4070 Ti Super, 30 s take)

- Inference on the 30 s clip: about 1.7 s. The first run also downloaded the weights (4 min 50 s).
- Peak torch VRAM allocated: 0.25 GiB.
- Output is 48 kHz mono pcm_s16le, the same length as the input.

## Test next to voiceclean

The test is recorded in `notes/records/2026-11-22-voiceenhance-clearvoice-test.md`. The three takes
for listening are the `_lufs` files in `notes/tmp/gpu-tests/voiceenhance/` (gitignored): `raw_lufs.wav`,
`voiceclean_lufs.wav` and `clearvoice_lufs.wav`. the maintainer picks by ear.

## On CPU

Enhancement runs on the CPU by default: `torch`/`torchaudio` come from the PyTorch CPU
index, so `uv sync` pulls no CUDA wheels (P8.03). Pass `--device cuda` on a machine
with a GPU.
