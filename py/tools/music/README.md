# music

Looping music beds on a robust beat grid, plus the kick hits of the
finished bed. This is the Python tool behind the `music` node kind
(`packages/nodes/src/music.ts`); it needs `ffmpeg` and `ffprobe` on
PATH and no model or network access.

## The `build` operation

One bridge operation, `build` (architecture.md section 6): it reads one
request JSON on stdin, with the source track as the `audio` input, and
writes one response JSON on stdout. The outputs in the response are
`bed` (`bed.wav`, the looped bed at 48 kHz stereo float) and `hits`
(`music-hits.json`: kick frames and strengths, the stretched beat
period as `beat_s` (the kit hits field name; no alias is written),
section bounds, speed, bars and loops).

The tool decodes the picked section, fits a robust onset line (never a
tempo guess), resolves subdivisions and half-beat phase from kick and
snare strength, chooses bar one, snaps the section to whole bars, and
loops it with crossfades on the beat. The crossfade and the trimmed
loop tail are the same length in finished-bed seconds, so every seam
advances by exactly one stretched section. A plan whose seam tail runs
past the end of the file is refused instead of rendering a bed that
drifts one missing tail per loop.

Params (wire names, defaults from `BuildRequest`):

| Param                 | Default | Meaning                                                                    |
| --------------------- | ------- | -------------------------------------------------------------------------- |
| `sectionStartSeconds` | 0       | Picked section start in the source, seconds.                               |
| `sectionEndSeconds`   | none    | Picked section end; none means to the end of the file.                     |
| `durationSeconds`     | none    | Target bed length; whole bars are stretched to it. None is one pass.       |
| `beatsPerBar`         | 4       | Beats per bar (8 for half-time trap bars).                                 |
| `crossfadeSeconds`    | 0.01    | Loop seam length in finished-bed seconds.                                  |
| `kickThreshold`       | 0.3     | Relative under-120 Hz kick strength that counts as a hit.                  |
| `fps`                 | 30      | Frame rate stamped into `music-hits.json` (the node passes its edit rate). |

## Finding codes

All registered in `packages/core/src/findings/registry.ts`:

- `CR-E2110`: the request has no `audio` input.
- `CR-E2121`: no beat grid fits the picked section.
- `CR-E2122`: the section holds no whole bar to loop (too short, an
  over-long crossfade, or the section or a seam tail past the file end).
- `CR-E2123`: the section cannot be decoded or the bed cannot be rendered.

## Use

Standalone, the tool speaks the bridge protocol on stdin and stdout:

```bash
# request.json is one bridge request for the build operation:
uv run --project py python -m music.cutroom_node build < request.json
```

Normally the `music` node kind calls it through the bridge runner, so
no request file is needed by hand.

## Development

```bash
uv run --project py pytest py/tools/music/tests -q
uv run --project py ruff check py/tools/music
```

The tests synthesize their own tracks (click trains with kicks and
snares, half-beat hats, hat offbeats) and need only `ffmpeg` on PATH;
the reel 06 `@real` node test pins the measured 0.39474 s period
(151.998 BPM, beat 0 at 0.815 s, downbeats on beats 30 + 8n, kit fit
residual under 21 ms). The plan texts naming a 0.48004 s family for
this track (`plan/tasks/P6.md` P6.02, `plan/spec.md` F-51) conflict
with that measurement; the measured fit is the acceptance evidence
pending the lead's plan correction and ruling.
