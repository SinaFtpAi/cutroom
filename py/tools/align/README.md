# align

Forced alignment of known text against audio. The transcriber (`system/tools/transcribe`)
gives Persian words where about 6 percent have zero length and the times drift. `align` keeps the
words and their order, and replaces each word's start and end with the times a wav2vec2 model finds
for it in the audio.

In Studio it reached the model only through the alignment API of
[whisperx](https://github.com/m-bain/whisperX) (`whisperx.load_align_model` and `whisperx.align`);
whisperx's transcription was never used. In Cutwright the same model loads directly through
transformers (`AutoModelForCTC`) and each window is placed with the CTC trellis/backtrack of the
torchaudio forced-alignment tutorial, the algorithm whisperx's aligner uses. whisperx 3.8.6 pins
torch~=2.8.0, torchvision~=0.23.0, numpy>=2.1 and `huggingface-hub<1.0.0`, which cannot resolve
beside the unified workspace's torch 2.11 line, so the direct backend keeps `uv --project py lock`
clean; the `@real` reel-15 test pins its times to the whisperx-written file within 20 ms.

## The pieces

1. **Load.** transformers loads the wav2vec2 CTC model named in `config/align.yaml` (for Persian,
   `jonatasgrosman/wav2vec2-large-xlsr-53-persian`, the default whisperx picks for `fa`) in
   float32. The file's length is probed, not decoded; each segment window is decoded to
   16 kHz mono by FFmpeg when its turn comes (`align/audio.py`). The bridge envelope check
   (`CR-W5101`) is windowed the same way: it decodes only a short span ending at each word
   (a `LONG_PAUSE_SECONDS` pre-roll plus a 2 s onset search, `align/envelope.py`), so a
   transcript holding only the chosen takes never decodes the rest of a long take. Audio
   between words further apart than that search is not decoded for the envelope check, and
   an onset more than 2 s before a word is not flagged for that word.
2. **Clean.** Zero-width characters (ZWNJ, ZWJ, tatweel) and punctuation are removed from each word
   before it goes to the model. The output keeps the original word text.
3. **Vocabulary check.** The model only has its own character set. A word that holds a character
   outside it (English in Latin script, digits, symbols) is not sent to the model. It keeps its old
   times and is flagged `"aligned": false`. With `vocab_fallback: false` those characters are dropped
   instead, and the rest of the word is aligned.
4. **Align.** Each transcript segment is cut from the audio with `window_padding_seconds` of padding
   on both sides, clamped to the file. The backend places the segment's words in that window with one
   model call per segment, so the word order cannot get mixed up.
5. **Support check.** Forced alignment always places every character somewhere in the window. When
   the audio does not hold a segment's text, the placement is packed at the window edge with
   near-zero confidence, and the times look like speech (40 ms words, 20 ms apart). A segment whose
   placed words have a mean `score` below `min_segment_score` is therefore not written. Its words
   keep their old times and get `"aligned": false`, and the run reports them as unsupported.
6. **Write.** Each placed word gets its start, end (3 decimals) and `score` (the model's confidence,
   0 to 1). Words that could not be placed keep their old times, get `"score": null` and
   `"aligned": false`. The file keeps the transcribe shape, with `words` rebuilt from the segments.

The support check cannot fix a transcript. A segment flagged as unsupported has text the audio does
not say: silence, or a line the transcriber repeated (on Taraneh's TXNE5265 transcript, three
segments: one on silence at 842.8 to 847.0 s and two repetition loops at 1376.1 to 1386.0 s and
1393.7 to 1401.5 s, 229 words in all). Those segments should be removed or re-transcribed by hand.
The threshold (0.3) sits in the empty gap of the confidence distribution of that full transcript:
the lowest real segment scores 0.46 and the three gated ones score 0.05, 0.13 and 0.18. A single
file calibrates it; check the flagged list on a new take before trusting it.

Every value lives in [`config/align.yaml`](config/align.yaml).

## Setup (inside WSL, once)

Needs `ffmpeg` on PATH and [uv](https://docs.astral.sh/uv/). The default device is the CPU
(float32, per segment window); a GPU is used only when `device: cuda` is set in
`config/align.yaml` or asked for through the bridge, and then a working NVIDIA driver
(`nvidia-smi` must work) is needed too. In the Cutwright workspace the tool syncs with every
other Python tool (torch >= 2.11.0 from the CUDA 12.6 index, numpy >= 1.26):

```bash
UV_CACHE_DIR=$HOME/.cache/cutwright/uv-cache uv --project py sync --all-packages
```

Once the model is cached, run with `HF_HUB_OFFLINE=1`. On the slow VPN, `from_pretrained` waited
on the Hugging Face hub for minutes before loading the cached weights, and the offline run took 10 s.

The first `run` downloads the Persian model into `~/.cache/cutwright/align` (the `cache_dir` in
`config/align.yaml`). No nltk sentence data is fetched: the backend places one segment per model
call, so it never splits text into sentences.

## Use

```bash
# Aligned transcript next to the input (TXNE5265-aligned.json):
uv run align run audio/TXNE5265-clean-pre.wav transcripts/TXNE5265.json

# Choose the output:
uv run align run take.wav take.json -o out/take-aligned.json

# Compare two files: zero-length words, mean word length, mean absolute start-time change:
uv run align stats transcripts/TXNE5265.json out/TXNE5265-aligned.json
```

`align run` prints how many words were aligned, how many were out of vocabulary, how many were
unsupported by the audio, how many were not placed, and how long the alignment took (model loading
is not counted).

## Models

The alignment model is `jonatasgrosman/wav2vec2-large-xlsr-53-persian` (Apache-2.0 according to its
model card). It is a wav2vec2 CTC model fine-tuned for Persian, and it places characters, not
words, so Persian word text is aligned directly. The weights load only through Hugging Face
transformers, from the cache directory in the config.

## CPU, and the ONNX trial (P8.05)

The CPU engine is the same wav2vec2 CTC model in float32, run once per segment window. On
this machine (12 threads available to the OS, torch using 6) one 5 s window took 1.18 s on
the CPU against 0.01 s on CUDA in a scratch run; per-segment windows keep the total work
proportional to the speech being aligned. The full reel-15 @real run (1006 s of audio,
1430 aligned words, CPU) reproduced the stored word times at the LB-2 rate (at least 99%
within 20 ms) in 131 s wall.

An ONNX export was tried and is **not** kept. Exporting the model with `torch.onnx.export`
(legacy exporter, opset 17) produced a 1.26 GB graph whose logits matched torch to a maximum
absolute difference of 0.0004, and ONNX Runtime ran the same 5 s synthetic window warm in
0.81 s against torch's 2.16 s under parallel load. Keeping it as a second engine still needs
what this task's files cannot land: the P8.02 bench record proving the win at word times
identical within 5 ms on real speech, an `onnxruntime` entry in the workspace lock and
licence allow list, and a registry entry in `packages/core/src/engines.ts`. Revisit when the
bench lands; the export itself needs no code change in this tool.

## Development

```bash
UV_CACHE_DIR=$HOME/.cache/cutwright/uv-cache uv --project py run ruff check py/tools/align
UV_CACHE_DIR=$HOME/.cache/cutwright/uv-cache uv --project py run mypy --config-file py/mypy.ini py/tools/align
UV_CACHE_DIR=$HOME/.cache/cutwright/uv-cache uv --project py run pytest py/tools/align
```

The tests replace the model with a fake (`tests/fakes.py`). They need no GPU and no network.

## License

This tool's code is written for this repository. The trellis/backtrack follows the torchaudio
forced-alignment tutorial (PyTorch tutorial code, BSD-3-Clause family notices apply upstream);
no whisperx code is copied. The model weights are Apache-2.0 (see above). Alignment output is data
derived from the maintainer's own audio.

## On CPU

Forced alignment runs on the CPU by default: `torch` comes from the PyTorch CPU
index, so `uv sync` pulls no CUDA wheels, and the model runs in float32 (P8.03).
`device: auto` uses the CPU; pass `cuda` only on a machine with a GPU.
