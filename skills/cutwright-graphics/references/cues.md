# Placing cues

Back to [the graphics skill](../SKILL.md).

A cue places one block on one graphics layer, anchored to the timeline, with variables checked against the block manifest. Cues live in `edit.yaml` under `cues:`. The schema is frozen: `cutwright schema cues` is the live truth.

## Cue shape

```yaml
cues:
  - block: starter/stat-counter
    at: { word: '1400', segment: L04 }
    layer: front
    vars:
      value: '1400'
      label: 'pages'
      caption: 'written in three years'
      percent: 70
  - block: series/chip
    at: { word: 'cache', segment: L06 }
    layer: back
    vars: { label: 'Cache', tone: blue, x: 540, y: 435 }
```

- `block` is a manifest name from `cutwright blocks list`. An unknown or filtered-out block fails with `CR-E6110`.
- `at` is exactly one anchor kind (table below).
- `layer` is `back`, `front`, `wall` or `full`, and must be in the block manifest's `layer` list (`CR-E6111`).
- `vars` is optional; manifest defaults fill omitted variables. Unknown, mistyped, out-of-enum or missing required variables fail with `CR-E6101` and a did-you-mean suggestion where one is near.
- `enabled: false` excludes the cue from the compiled cues without deleting it.
- `effects` attaches installed registry components (for example a camera shake or text effect) to the cue. A component is an install from `cutwright blocks add` whose composition lives under `compositions/components/`; a non-component block is refused (`CR-E1104`) and component variables follow `CR-E6101` with effect key paths. See `cutwright-blocks` for components.

## Anchors

| Anchor                          | Lands on                                                         | Notes                                                                                                        |
| ------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `{ word, segment }`             | The spoken word's start frame in that segment                    | Exact aligned word text, no normalisation. Use `occurrence` (0-based) when the word repeats.                 |
| `{ segment }`                   | The segment's first frame                                        | Use for a moment tied to a whole line rather than one word.                                                  |
| `{ segment, segmentEnd: true }` | The segment's first frame after its end                          | Use for something starting at the cut; an `until_segment_end` block here would end immediately (`CR-E6106`). |
| `{ marker }`                    | The named marker from `edit.markers`                             | Markers are named points in the edit; use stable names because cues refer to them.                           |
| `{ frame }`                     | An absolute timeline frame (whole number at or after 0)          | Use only when the timing is locked; a recut does not move a frame anchor.                                    |
| `{ seconds }`                   | An absolute timeline time in seconds, converted to nearest frame | Use only when the timing is locked.                                                                          |

Anchor rules:

- A word anchor needs its `segment`; `occurrence` belongs only to a word anchor and `segmentEnd` only to a segment anchor. Mixing kinds fails the schema.
- Word matching is exact text equality against aligned words, including the language, digits and ZWNJ. If a word is not in the transcript, fix the anchor; do not edit the transcript.
- An unknown segment, unknown word occurrence, unknown marker or malformed frame fails with `CR-E6105`. A marker or segment the compiler cannot find fails at compile time.
- Prefer word anchors so a recut moves the cue with the speech. Use a segment or marker anchor for named timeline moments, and absolute frame or seconds only when the timing is locked.
- A word-anchored cue should sit on its word: cue QA (`CR-E6109`) expects the cue start within one frame of the word start. Do not add a manual lead-in frame to a word anchor; if a prop must be visible earlier, anchor it earlier on the timeline (a preceding word or segment) so it is on screen for the line's first frame (2026-11-19).

## Duration and end

Cues have no duration key. The block manifest owns the rule:

- `duration.min_s` is the shortest allowed on-screen time in seconds. A resolved cue shorter than this fails with `CR-E6106`.
- `duration.default` is a number of seconds or the literal `until_segment_end`. The default ends the cue that many frames after the anchor, or at the anchored segment's end frame for `until_segment_end`.
- `until_segment_end` needs an anchor that names a segment (a segment anchor or a word anchor in a segment); otherwise it fails with `CR-E6106`.
- To change how long a moment lasts, choose a block whose duration rule fits, split it into sequential cues anchored to different words, or anchor to the segment and use a block with `until_segment_end`. Do not invent a duration key.
- To end a prop at a cut, use a block with `until_segment_end` anchored inside that segment, or place the next cue on the cut word. Check `f-1` and `f` at the cut (2026-11-19).

## Layers and overlap

| Layer   | Renders                                  | Typical use                                                       |
| ------- | ---------------------------------------- | ----------------------------------------------------------------- |
| `back`  | Behind the person, through the matte     | Wall words, props in the room, band scenes behind a speaker       |
| `front` | Over the person, below nothing           | Cards, captions, overlays and lower thirds                        |
| `wall`  | In the room layer                        | Room-space graphics that sit on the wall surface                  |
| `full`  | Drops the person for a full-frame moment | Chapter sheets, covers and openings only when the playbook allows |

- A cue requires its layer to be in the block manifest's `layer` list (`CR-E6111`). Many blocks allow `back` and `front`; starter cards are `front`; cover and chapter blocks are `full`.
- Cues on one layer must not overlap: cue QA uses `CR-E6107` for a shared frame span. Spans are half-open, so one cue ending where the next starts touches but does not overlap.
- Stack different layers when two elements must be on screen together (for example a back prop with a front card, or captions over a back graphic). On one layer, move one cue out or sequence two cues.
- Clear a leaving title before a new label moves into its space (about 7 frames, 2026-11-27), and keep containers from growing over their contents on a cut (2026-11-19).
- A prop behind the head appears on the word that names it and leaves at the cut; never park a logo across face shots (2026-11-11).
- Never use a `full` cue to replace a talking speaker mid-sentence for a graphic; the playbook owns any full-frame layout (2026-11-27).

## Variables

- Manifest variable types are `string`, `number`, `boolean`, `enum` (values listed), `color` and `media`. A variable with no default is required; unknown variables get a did-you-mean suggestion (`CR-E6101`).
- Numbers must be finite; enums must use one of the manifest values; booleans are `true` or `false`; strings and colors are strings. Read variable descriptions and defaults from `cutwright blocks list --json`.
- A `media` variable takes a media-store hash: 64 lowercase hex characters, never a file path. The generator resolves the hash to a staged asset path for the block (see `cutwright-blocks` for media and asset sourcing).
- Colour variables use the format palette values. Blocks can also read palette tokens from `window.__CUTWRIGHT__.palette`; keep colours in the format's `graphics.palette` so a theme change reaches every block.
- Text variables use only words the speaker said or facts present in the brief and sources. Never invent a number, price, city, name or artifact; no emoji unless the playbook asks; no em dash or en dash (`CR-E5202`). Persian digits, ZWNJ, bidi and mixed Latin runs follow `cutwright-captions`.
- A block's `effects` variables validate against the component manifest the same way, with key paths under `cues[i].effects[j].vars.<id>`.
- If a block lists `sounds` (for example a whoosh), the mix places each `<audio>` element at the cue's start frame with its gain; the block cannot drop it. Match a cue to a real recorded sound by anchoring both the cue and `sound.sfx` to the same word or frame (2026-11-14).

## Timing a scene

- A line's first prop must already be on screen on the line's first frame, not enter after the cut. Start its appear 6 to 8 frames before the segment's first frame, or choose a block whose first frame already draws it. Never leave an empty band at a cut when the format fills that band (2026-11-19, 2026-11-27).
- A prop tied to a word lands on that word. To hold a state for a long line, use a state-change cue on a later word (a second cue with the new values or an effect) rather than one motion stretched too long (2026-11-16).
- A prop behind the head appears on the naming word and leaves at the cut (2026-11-11). Match the picture to a real sound in the recording by timing the cue and the sound entry together (2026-11-14).
- Verify gestures on a frame sheet before anchoring a label to a gesture frame; optical-flow alone can pick up a small chest movement (2026-11-11).
- If a cue names a block outside the preset `graphics.blocks` filter or a block with manifest findings, the block is not discovered and the cue fails as unknown (`CR-E6110`). Run `cutwright blocks lint` first when a cue fails on a block that exists.

## Commands and guards

- `cutwright lint <edit> --json`: static schema, reference and text guards (edit keys, cue shape, caption text). Text codes include `CR-E5201`, `CR-E5202` and `CR-E5301`. It does not resolve cue anchors or look up block manifests.
- `cutwright check <edit> --json`: lint plus cue resolution against block manifests and the timeline, layer page generation and browser audits on cue start and end frames (add `--at <seconds|fN>` for more frames, `--snapshots` for stills). Cue resolution codes here include `CR-E6101`, `CR-E6105`, `CR-E6106`, `CR-E6110` and `CR-E6111`; page audit codes include `CR-E7501` to `CR-E7506`. `cutwright run <edit>` resolves cues again in the cues node.
- `cutwright qa <edit> --json`: export QA on the rendered final (size, rate, frame count, loudness and colour tags). It does not replace cue QA.
- Cue QA guards in `@cutwright/qa`: `CR-E6107` same-layer overlap, `CR-E6108` crop outside the safe area, `CR-E6109` word timing or unknown word occurrence. Keep cues within one frame of the word, inside the safe area and non-overlapping on a layer so they pass.
- `cutwright stills <edit> --at cut --at anchor --json` and `cutwright stills <edit> --at <frame|time> --json`: capture stills to check placement, hand clearance, text fit and cut pairs `f-1` and `f`.
- Read `docs/findings/<code>.md` or use `cutwright-debug` when a fix is unclear. Fix the cue or block; never suppress a finding.

## Worked scene

A back chip and a front flow line followed by a front callout card, with a surface effect on the card:

```yaml
markers:
  - { name: product, at: 12.5 }

cues:
  - block: series/chip
    at: { segment: L04 }
    layer: back
    vars: { label: 'Queue', tone: blue, width: 360, height: 152, x: 540, y: 435 }
  - block: series/flow
    at: { word: 'signal', segment: L04 }
    layer: front
    vars: { x: 240, y: 560, x2: 840, y2: 560, tone: blue }
  - block: starter/callout-card
    at: { word: 'clear', segment: L05 }
    layer: front
    vars: { label: 'Takeaway', text: 'Keep the face visible while the idea lands' }
    effects:
      - component: camera-shake
        vars: { shakeIntensity: 1.5 }
```

The chip on `back` and the flow line on `front` overlap in time on purpose (the chip holds while the flow line enters) and each carries its own anchored moment. Same-layer overlap raises `CR-E6107` on any layer by default; cue QA skips a layer only when the caller passes it in `allowOverlappingLayers`. So split overlapping cues across layers or sequence their frames. The callout uses a registry component installed with `cutwright blocks add camera-shake`; without that install, the effect fails as an unknown component (`CR-E6110`). Effect variable names, types and ranges come from the installed component manifest in its `block.yaml`; check there before setting `vars`.

## Checklist before render

- Every cue has a real block, one valid anchor, an allowed layer and valid variables.
- Word anchors use the exact spoken word and `occurrence` where needed; each starts within one frame of its word.
- Durations meet the manifest minimum; `until_segment_end` anchors name a segment; first props are on screen at the line's first frame.
- Same-layer cues do not overlap; stacked cues use different layers; containers change size on the cut.
- Cue text adds no invented fact, number, city or emoji and has no em/en dash; Persian and mixed lines follow `cutwright-captions`.
- `cutwright lint` and `cutwright check` report no error findings, and the stills pass the look checklist in [look-craft.md](look-craft.md).
