# voiceclean

Voice cleanup for the cut audio: DeepFilterNet 3 removes the background noise, then an
FFmpeg EQ chain shapes the voice. It reads any audio or video file and writes a
48 kHz mono 32 bit float wav. In a compiled plan the compiler wires this tool after
`cut-reel`, so it cleans only the picked takes already cut, never a raw take (task P8.11).

## The chain

1. **DeepFilterNet 3** (`deepfilternet==0.5.6`, default attenuation) at 48 kHz.
   Long takes are cut into 60 s chunks with a 1 s crossfade, so memory stays flat.
2. **FFmpeg EQ**, built from the structured values in the config:
   high-pass at 80 Hz, three equalizer bands (250 Hz, 3.5 kHz, 9 kHz shelf),
   a compressor and a de-esser.
3. **Loudness** (optional, `loudnorm`): EBU R128 at -14 LUFS, for the final mix only.
   Off by default; `--loudnorm` turns it on for one run.

The output is 32 bit float (`pcm_f32le`) because the chain adds up to about 8 dB of
gain, and integer PCM would clip every peak above full scale. The whole chain stays float
from decode to encode, and the format is set under `output` in the config.

Every value lives in [`config/voiceclean.yaml`](config/voiceclean.yaml).

## Setup (inside WSL, once)

Needs `ffmpeg` on PATH and [uv](https://docs.astral.sh/uv/). uv fetches Python 3.11
(torch 2.1.2 has no wheels for newer versions) and the CPU-only torch build.

```bash
cd system/tools/voiceclean
uv sync
```

The first run downloads the DeepFilterNet 3 model into `~/.cache/DeepFilterNet`.

## Use

```bash
# Output defaults to <source>-clean.wav next to the source:
uv run voiceclean run take.wav

# Choose the output, and normalize loudness for the final mix:
uv run voiceclean run take.wav -o take-clean.wav --loudnorm
```

## Development

```bash
uv run ruff check . && uv run ruff format --check . && uv run mypy src tests
uv run pytest -q
```

The tests cover the config loader, the filter string builder and the chunk
planner. They run no model; the DeepFilterNet step is checked by running the tool
on a real take.

## On CPU

Voiceclean runs on the CPU: `torch`/`torchaudio` come from the PyTorch CPU index, so
`uv sync` pulls no CUDA wheels (P8.03). DeepFilterNet needs no GPU.
