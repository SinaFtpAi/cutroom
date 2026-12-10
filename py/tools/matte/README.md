# matte

Person matting for the takes. RobustVideoMatting (RVM, ResNet50 weights) runs on the GPU and
writes a grayscale alpha video, white is the person and black is the background, at the size
and frame rate of the source. `matte head` then reads the head and shoulders from that alpha,
frame by frame, as JSON.

## The pieces

1. **Decode.** FFmpeg streams the source as raw RGB frames through a pipe. Rotation metadata is applied.
2. **Matte.** RVM runs frame by frame in fp32 on CUDA at `downsample_ratio` (0.25 in the config).
   The recurrent state of the network carries over from one frame to the next, which keeps the matte steady.
3. **Encode.** The alpha goes to FFmpeg through a pipe as libx264, CRF 10, yuv420p, full range
   (`color_range: pc`), so 255 is opaque. `ffmpeg ... -filter_complex alphamerge` reads it directly.
4. **Head** (`matte head`). Per frame: the top of the head is the first row where at least 3 percent
   of the middle 70 percent of the width is person. The head center is the mean x of the person pixels
   in the 260 px band under that top. The shoulder width is the widest unbroken run of person pixels 600 px under the top (the torso, not an arm across a gap).

Every value lives in [`config/matte.yaml`](config/matte.yaml).

## Setup (inside WSL, once)

Needs `ffmpeg` and `ffprobe` on PATH, a working NVIDIA driver (`nvidia-smi` must work), and
[uv](https://docs.astral.sh/uv/). uv fetches Python 3.12 and the CUDA 12.6 build of torch from the
PyTorch index.

```bash
cd system/tools/matte
uv sync --group dev
```

The first `run` downloads `rvm_resnet50.pth` (108 MB, from the RobustVideoMatting v1.0.0 release)
into `~/.cache/sina-matte` and checks its SHA-256 before use.

## Use

```bash
# Alpha video next to the source, named <source>-alpha.mp4:
uv run matte run take.mp4

# Head JSON for that alpha, to a file or to stdout:
uv run matte head take-alpha.mp4 -o take-head.json
```

The head JSON has the frame rate, the size, and one row per frame:

```json
{"fps": 30.0, "width": 1440, "height": 2560, "frames": [[412, 706.5, 618], [null, null, null]]}
```

A `null` row means the frame has no person in it.

## Models

`model.variant` picks `resnet50` (default, cleanest edges) or `mobilenetv3` (faster, softer edges).
The sha256 for mobilenetv3 is not pinned yet, so the download is not checked for it.

## Development

```bash
uv run ruff check . && uv run ruff format --check . && uv run mypy src tests
uv run pytest -q
```

The tests cover the config loader and the head logic on a synthetic alpha. They run no model.

## License

`src/matte/rvm/` is the model code of RobustVideoMatting (GPL-3.0), copied unmodified; see
`src/matte/rvm/LICENSE` and `src/matte/rvm/SOURCE.txt`. The weights come from the same project's
release.
