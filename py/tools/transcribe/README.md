# transcribe

Persian (Farsi) speech to text with a timestamp on every word, for cutting the
reels. It reads any audio or video file (a 4K `.mov` straight from the camera
works) and writes JSON:

```json
{
  "source": "take-03.mov",
  "engine": "taraneh",
  "model": "areffarhadi/Taraneh-WLarge",
  "duration": 184.52,
  "segments": [
    {
      "start": 3.1,
      "end": 5.4,
      "text": "دولوپر می‌گه پروژه آماده‌ست",
      "words": [{ "text": "دولوپر", "start": 3.18, "end": 3.62 }]
    }
  ],
  "words": [{ "text": "دولوپر", "start": 3.18, "end": 3.62 }]
}
```

## The model: Taraneh-WLarge

Chosen on 2026-10-12 as the best openly available Persian model for this job:

- **Accuracy.** Whisper large-v3 fine-tuned on about 1,560 hours of Persian
  ([Taraneh-ASR](https://github.com/areffarhadi/persian-asr), MIT). Reported
  WER: 3.86% on FLEURS, 3.34% on Common Voice, 13.42% on a YouTube set, and
  18.00% on PSRB, a benchmark it never saw in training. For comparison, the
  [PSRB paper](https://arxiv.org/pdf/2505.21230) measured 19.30% for the best
  commercial Persian system and 33.93% for faster-whisper. The scores come from
  different papers with different text normalization, so they are a guide, not
  an exact ranking.
- **Word timing built in.** Its forced alignment reads two of the decoder's
  attention heads and reports about 38 ms mean error per word on FarsDat.
  That timing is what the cut and the animations hang on.
- **Others considered.** BuzzASR's Persian Whisper reports good Common Voice
  numbers, and navidved's Gooya tops a community leaderboard, but neither
  published as many results, and we found no word aligner for either. Qwen3-ASR
  models (including Taraneh's own) scored lower on every set.

**Open risk: English terms.** The papers say nothing about code switching.
A Persian model may write "PowerShell" as «پاورشل». Two guards:

1. [`config/glossary.yaml`](config/glossary.yaml) maps Persian spellings of
   tech terms back to Latin script, keeping the word timing. Add any spelling
   a transcript gets wrong.
2. `transcribe bakeoff` runs plain Whisper large-v3 on the same file, which
   often keeps English in Latin script, so the two can be compared on your
   own voice before you commit to one.

The Taraneh code is used from its repository at a pinned commit (see
`config/transcribe.yaml`), not copied here, because the repository states a
license for the models but not for the code.

## Setup (inside WSL, once)

Needs Python 3.11 to 3.13, `git`, FFmpeg and [uv](https://docs.astral.sh/uv/).
An NVIDIA GPU makes it much faster but is not required.

```bash
sudo apt install ffmpeg git
cd system/tools/transcribe
uv sync              # cloud engine only (gemini, no GPU or torch)
uv sync --extra fast # local engines (includes --extra local; or use --extra local alone); CTranslate2 decoding; add --extra baseline for the Whisper large-v3 comparison
```

The first run clones the Taraneh code and downloads the model (about 3 GB)
into `~/.cache`. With `--extra fast` installed, it also converts the model to
CTranslate2 once (about 3 GB more, in
`~/.cache/cutwright/transcribe/ct2/areffarhadi--Taraneh-WLarge-float16`). A run
prints `Converting ... to CTranslate2 (one time)` the first time and nothing
after that. If you see `CTranslate2 conversion failed`, the run carries on
with the slower Transformers decoder; delete that folder and run again.

**CUDA libraries.** torch in this env ships CUDA 13, but CTranslate2 (the
fast Taraneh path and the Whisper baseline) is built for CUDA 12 and needs
`libcublas.so.12`. Both extras therefore install the `nvidia-cublas-cu12`
wheel, and the tool loads it from the env on its own
(`src/transcribe/cudalibs.py`), so no `LD_LIBRARY_PATH` or system CUDA
install is needed. A `libcublas.so.12 not found` error means the extras are
missing: run `uv sync --extra fast --extra baseline` again.

## CPU engine: taraneh-ct2-int8

`taraneh-ct2-int8` decodes the same checkpoint with CTranslate2 at
int8 on the CPU (task P8.04). The transcript shape is the same; only
the decoder and its weights differ. It is **not** the bridge CPU
default: the `@real` acceptance is measured and not met on this
machine (WER delta 6.8 points against float, decode 1.50x and
end-to-end 1.33x, below the 1-point and 2x thresholds; numbers
below). An int8-only excerpt cannot prove the acceptance, because
the forced aligner is common to both paths. Until a quiet-machine
run of `tests/test_taraneh_ct2_int8_real.py` passes (it measures
both paths on the same clips and prints the WER delta and both
timings), a bridge `local` run keeps the float taraneh engine on
CPU and GPU alike. Use the int8 engine explicitly through the CLI
meanwhile. Make the int8 weights once, into the same gitignored
cache as the float16 copy:

```bash
uv run transcribe convert            # writes ~/.cache/cutwright/transcribe/ct2/areffarhadi--Taraneh-WLarge-int8
uv run transcribe run take-03.mov --engine taraneh-ct2-int8
```

`convert` runs the CTranslate2 transformers converter with
`--quantization int8`, saves the Whisper processor (tokenizer and
preprocessor files) next to the weights, prints the sha256 of
`model.bin` and records it in `scripts/models.json` at the repo root
(`--models-json` overrides that path). Verify a cached copy with
`sha256sum ~/.cache/cutwright/transcribe/ct2/areffarhadi--Taraneh-WLarge-int8/model.bin`.
The checkpoint licence is MIT (model card), recorded with the hash.
Decoder threads come from `taraneh.threads` in
`config/transcribe.yaml` (0 = CTranslate2 default); set it to the
node's share of cores on a shared machine. Checkpoint contract: the
first explicit decode auto-converts a missing folder, like the float
path; `convert` pre-makes it and records the hash ahead of time. If
no complete int8 checkpoint can be made, the engine raises a typed
error that the bridge reports as CR-E2111 with the `transcribe
convert` remedy, never a silent fallback to another engine. The
bridge contract itself is unchanged.

To run the acceptance measurement (quiet machine, real fixtures):

```bash
CUTWRIGHT_RUN_REAL_TRANSCRIBE=1 uv run pytest tests/test_taraneh_ct2_int8_real.py -s
```

It transcribes the reel-15 (and story, when its footage is present)
clip with both the float CPU path and the int8 engine, prints the
WER delta against the float output and the decode-only and
end-to-end times for both, and asserts the task thresholds (within
1 WER point, at least 2x on both timings). Only a passing run may
re-enable int8 as the bridge CPU default.

Both-paths acceptance measurement (2026-12-14, this build machine
under parallel-worker load, so treat the times as a loaded-machine
signal; shipped settings, CTranslate2 default threads): the reel-15
first-30 s clip holds 17.8 s of VAD speech in 5 clips and 44 stored
reference words. Word error rate against that reference: float
0.0000, int8 0.0682, a delta of 6.8 points; int8 against the float
output is also 0.0682. Decode-only: float 43.1 s, int8 28.7 s,
1.50x. End to end: float 224.2 s, int8 168.0 s, 1.33x. The test
prints those lines and then fails its thresholds (within 1 WER
point, at least 2x on both timings), so the CPU default stays gated
on the float taraneh engine. The stories fixture has no footage on
this machine (`fixtures.manifest.yaml` records the fallback), so the
story leg stays skipped until its footage exists. Rerun the command
above on a quiet machine before revisiting the thresholds.

## Use

```bash
# One file, transcript next to it (take-03.json):
uv run transcribe run ~/videos/01-wsl/footage/take-03.mov

# Choose the output or the engine:
uv run transcribe run take-03.mov -o out/take-03.json --engine whisper

# Compare both engines on the same clip (writes both JSONs and a side by side report):
uv run transcribe bakeoff test-10s.mov -o bakeoff/
```

**First real run (2026-10-13), about 28 minutes of Demo's takes:** Taraneh's
Persian is accurate and its word times are usable for cutting. English terms
often come out in Persian script, so the glossary matters; add each new
spelling a transcript gets wrong. The Whisper baseline could not be downloaded
at the time; Taraneh stays the engine. When Hugging Face is slow, run with
`HF_HUB_OFFLINE=1` once the models are cached.

**2026-11-14:** the CTranslate2 path works now (it had always fallen back to
Transformers) and `bakeoff` runs both engines on the GPU. On a 20 s clip of
reel 07, Taraneh gives the same text on both decoders in about half the time
(9.4 s against 18.3 s, model loading included). Whisper large-v3 got more
words wrong («سو یوزم», «ساید»), so Taraneh stays the engine.

## Cloud engine: gemini (no GPU)

The `gemini` engine sends the audio through OpenRouter to
`google/gemini-3.8-flash` (set as `model` in the `gemini:` block of
[`config/transcribe.yaml`](config/transcribe.yaml)) in one call and returns timed
phrases. It needs no GPU, torch or downloaded weights, so it runs on a plain CPU
server; some creators use this engine.

```bash
uv run transcribe run <file> --engine gemini -o <out.json>
```

The key comes from the `OPENROUTER_API_KEY` environment variable or from
`system/tools/openrouter/.env`; it never goes in the YAML. Only mono MP3 audio is
uploaded (no video, no GPS metadata). Audio longer than `max_audio_s` (1200 s)
is refused; split it first. Word times are phrase spans shared out by word
length, so cut on phrase edges or run `system/tools/align` for exact word times.
`--model <id>` overrides the configured model for that run (gemini engine only).

## How it works

1. **Audio:** FFmpeg decodes the file to 16 kHz mono.
2. **Speech detection:** Silero VAD finds where you speak, so silence never
   reaches the model (silence is where Whisper style models invent words).
3. **Segments:** spans with short pauses between them are decoded together
   for context, always under Whisper's 30 second window.
4. **Recognition:** each segment is transcribed (CTranslate2 when the `fast`
   extra is installed, else Transformers), then aligned word by word.
5. **Glossary:** Persian spellings of tech terms become Latin script.
6. **Output:** word times are shifted to seconds from the start of the file.

Settings (VAD sensitivity, segment length, model, GPU precision) live in
[`config/transcribe.yaml`](config/transcribe.yaml).

## Development

```bash
uv sync --group dev
uv run ruff check . && uv run ruff format --check . && uv run mypy src tests
uv run pytest --cov
```

Unit tests cover everything except the local model wrappers (`vad.py` and the
local engines), which need the downloaded weights and are checked with
`transcribe bakeoff`. Tests for the gemini engine need no key and no network.

## Notes moved from demo_codes memory

- Test local transcription on a real clip before reporting quality. Check Persian accuracy, English terms in Latin and word timing. If local results are poor, recommend a speech-to-text API only after testing it (maintainer, 2026-10-12).

## On CPU

The local engines run on the CPU by default: `torch` comes from the PyTorch CPU index,
so `uv sync` pulls no torch CUDA wheels, and CPU Whisper runs in float32 (P8.03). The
API engine is unaffected. `nvidia-cublas-cu12` stays because the CTranslate2 wheel
opens it on Linux even on the CPU path.
