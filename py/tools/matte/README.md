# matte

Head tracking for the takes: `matte head` reads the head and shoulders from a
grayscale alpha matte, frame by frame, as JSON. It does not make the matte;
that is `mattehq` (BiRefNet) in Cutwright, and the bridge operation here is
`head` (`python -m matte.cutwright_node head`).

## The pieces

1. **Decode.** FFmpeg streams the alpha as raw gray frames through a pipe.
   Rotation metadata is applied.
2. **Head.** Per frame: the top of the head is the first row where at least 3
   percent of the middle 70 percent of the width is person. The head center
   is the mean x of the person pixels in the 260 px band under that top. The
   shoulder width is the widest unbroken run of person pixels 600 px under
   the top (the torso, not an arm across a gap).

Every value lives in [`config/matte.yaml`](config/matte.yaml).

## Use

```bash
# Head JSON for an alpha, to a file or to stdout:
uv run matte head take-alpha.mp4 -o take-head.json
```

The head JSON has the frame rate, the size, and one row per frame:

```json
{
  "fps": 30.0,
  "width": 1440,
  "height": 2560,
  "frames": [
    [412, 706.5, 618],
    [null, null, null]
  ]
}
```

A `null` row means the frame has no person in it.

## What did not migrate

The Studio tool also ran RobustVideoMatting (RVM) to make the alpha. That
code and its weights are GPL-3.0, and constitution C6 forbids depending on
GPL code, so the RVM engine was not copied into Cutwright. Demo had already
picked BiRefNet (`mattehq`) over RVM on 2026-11-23, so nothing is lost: the
alpha comes from `mattehq`, the head JSON from this tool.

## Development

```bash
uv run pytest py/tools/matte
```

The tests cover the config loader and the head logic on a synthetic alpha.
They run no model.
