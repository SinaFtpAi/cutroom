# Reel 15 scenes as cues (task P5.07)

Every scene of the Studio reel 15 stage (`creators/demo/reels/15-twenty-times-faster/stage/scenes.js`,
scenes `S.L01` to `S.L19`) mapped to Cutwright blocks and their variables.
A scene becomes one or more overlapping cues: each cue mounts one block
with its own `x`/`y` placement (and the sizes and tones below), so
multi-prop scenes place several positioned props at once. This file is
the map the P5.07 task asks for; the series-props suite pins that every
scene id below still appears in this file.

## Shared gaps (named, not hidden)

- Mid-scene beats at spoken anchors (slam, grow, fall, strike in
  `scenes.js`) are cue timing, not block variables. Blocks expose
  placement, sizes, tones and end states; their internal entrances are
  fixed (slam-in at frame 12, the bar-compare changeover at frame 72).
  A scene that changes state mid-cue takes two cues (before, after),
  each anchored at its spoken word.
- Reel-wide flashes, tints and shakes (`window.REEL` in `scenes.js`) are
  engine effects from P5.06, not blocks; no scene mapping below needs a
  block for them.
- `strike` (the red line through an old stat) is a scene-local helper.
  Only `series/bar-compare` carries a strike, inside its own changeover.
  Striking a standalone stat (L05, L13, L14Bb small old stats, L17Ab
  Electron chip) has no block: gap.
- Bare word labels drawn with `H.text` in scenes (Rust, SQLite, HTML,
  CPU, Discord, CTO, JS, template headings) have no text block. The
  nearest block is `series/chip`, which adds a panel box around the
  word: gap for bare labels.
- The `phone`, `clock`, `pkg`, `lock`, `key`, `wall`, `arrow`, `tag`
  and `button` props of `props.js` have no blocks and no reel 15 scene
  uses them (L15 draws its phone from panels). Library-only gap,
  outside reel 15 scope. `panel` and `flow` do have blocks since the
  fix round.

## Scene map

- L01 (70/s sluggish, then 20x green): `series/server` (state bad then
  ok, x215 y385, scale_pct 86, accent empty so state picks red then
  green) + `series/flow` (x310 to x470, tone bad then ok) +
  `series/bar-compare` or `series/spark` (value 20x, x685 y455) over a
  `series/bar-compare` bottom track. Partial: the 70-to-full track
  growth is the bar-compare changeover beat (cue timing, see gaps).
- L02 (cheap server, 1 core + 2 GB): two `series/panel` cues (96,235
  and 564,235, 420x390) + `series/server` (306,430, accent blue) +
  `series/flow` (410,430 to 564,430, tone blue) + `series/gear`
  (774,430, radius 56) replaced after the core cue by `series/counter`
  (value 1, fa_label core word, x774 y452) and `series/counter`
  (value 2, unit GB, x306 y452). Expressible as timed cues.
- L01B (70/s vs 1400/s comparison): `series/bar-compare` is this
  scene as one block (old/new values, tones, scale_max), plus a
  `series/server` cue (880,285, state bad then ok) and a `series/flow`
  cue (460,285 to 790,285). Expressible.
- L04 (70/s vs 1400/s comparison): same cue set as L01B
  (`series/bar-compare` + `series/server` at 880,285 + `series/flow`
  460,285 to 790,285), anchored at the L04 spoken words. Expressible.
- L02B (cheap hardware locked, code swapped): `series/panel`
  (96,240, 390x380, tone blue) + `series/server` (291,370, accent blue,
  scale_pct 80) + `series/gear` (210,535, radius 34, tone blue) +
  `series/counter` (value 1, x330 y566) + `series/flow` (486,430 to
  594,430) + `series/chip` (label `</>`, x789 y430, width 360,
  height 150) whose tone flips bad to ok at the swap cue. Expressible.
- L03 (live load benchmark): `series/browser` (x110 y310, width 220,
  height 190, tone blue) + `series/server` (860,405, accent blue) +
  two `series/flow` cues (340,385 to 760,385 and back at y430) +
  `series/magnifier` (moving x, y405, radius 34, tone blue). The
  sweeping bottom track and the scanning magnifier motion are
  frame-driven inside the scene, not cue variables: partial (props
  expressible, motion path a named gap).
- L05 (280 ms struck out to 13 ms): `series/browser` (105,290, 220x190,
  tone bad then ok) + `series/flow` (330,385 to 470,385) +
  `series/bar-compare` (old 280 ms bad, new 13 ms ok, scale_max 280).
  The mid-cue fall and strike are partial (see gaps).
- L06 (where did the speed come from): no block for the rushing speed
  trails; `series/counter` (value `?`, tone blue, centre) +
  `series/magnifier` (moving x, y430, radius 52, tone green). Partial:
  speed trails are a named gap.
- L07 (page through 3 programs): `series/browser` (435,220, 210x140,
  tone blue) or `series/counter` (value 3, tone bad) over three
  `series/panel` cues (PIPE_X 215/540/865, y430, 228x114) each with a
  `series/gear` cue (radius 30) and two `series/flow` cues between
  them. Expressible (three positioned cues per prop kind).
- L08 (Next.js, Django, Postgres chain lights up): three
  `series/chip` cues (215/540/865, y430, 228x114, labels Next.js,
  Django, Postgres, tone bad when lit) + two `series/flow` cues +
  `series/page-glyph` (189,260, 52x68, tone bad) +
  `series/gear` (540,295, radius 30, tone bad) +
  `series/db` (865,295, fill_pct 80, scale_pct 54, tone bad).
  Expressible.
- L09 (3 programs chatting): three `series/chip` cues (separating x
  offsets, y434) + `series/flow` cues both ways between neighbours and
  the overhead arc flow (215,345 via 540,275 to 865,345). The arc is a
  three-point flow; the flow block takes two points: partial (two
  flow cues approximate the arc, or one straight flow cue).
- L10 (three merge into one Rust): three `series/chip` cues converging
  (positions interpolate between cues; a single cue cannot move, so
  the merge is a timed-cue approximation) + `series/gear` (540,435,
  tone brand) + final `series/chip` (label Rust, x540 y435, 360x152,
  tone ok, filled false) flanked by two `series/gear` cues (290/790,
  radius 50, tone ok) + `series/spark` + `series/check` (540,282,
  radius 30). Partial: convergence motion is cue sequencing.
- L11 (SQLite inside Rust, no exit): `series/panel` (220,250, 460x370,
  tone ok when Rust, shifted x when blocked) + `series/db` (centre,
  fill_pct 85, scale_pct 74, tone ok) + `series/gear` (corner,
  radius 26) + two internal `series/flow` cues + exit
  `series/flow` (680,435 to 790,435, tone dim) into `series/panel`
  (790,365, 160x140, tone bad) with `series/cross` (870,435,
  radius 42, tone bad). Bare labels Rust and SQLite are the text gap.
- L12 (HTML built from templates): `series/chip` (label template,
  240,435, 250x128) + `series/flow` (365,435 to 470,435) +
  `series/gear` (540,435, radius 56) + `series/flow` (610,435 to
  705,435) + three `series/page-glyph` cues (720/774/828, 72x92) +
  `series/check` (922,325, radius 26). Expressible.
- L13 (CPU 14 ms to under 1 ms): `series/panel` (96,260, 260x240) +
  `series/gear` (226,355, radius 50) + `series/bar-compare` (old 14 ms
  bad, new value under 1 ms ok, scale_max 14). Partial: gear speed and
  colour flip are two cues; the struck-out old stat is inside
  bar-compare.
- L14 (lighter page reaches the user): `series/user` (215,435,
  radius 44) + `series/flow` (295,435 to 585,435) +
  `series/browser` (635,335, 250x200) + `series/spark`. Expressible.
- L14Ba (HTML page arrives): `series/flow` (180,430 to 420,430) +
  `series/page-glyph` (455,290, 170x220) + `series/flow` (660,430 to
  900,430). Expressible.
- L14Bb (HTML 61 KB to 10 KB, JS 14 files to 2): two `series/panel`
  cues (96,235 and 564,235, 420x390) + `series/page-glyph` (122,445,
  shrinking width/height between two cues) + `series/counter` cues
  (61 KB bad struck to a small dim copy inside bar-compare style, then
  10 KB ok) + `series/counter` (14 then 2 in the JS panel). Partial:
  the 14 falling JS tiles have no block (gap).
- L15 (phone on weak connection): custom panels in the scene, not the
  `props.phone` prop. Nearest blocks: `series/panel` cues for the
  signal panel and the phone frame (660,240, 200x380) +
  `series/flow` (340,435 to 640,435) + `series/gear` (760,435,
  radius 36) replaced by `series/check` (radius 46) + `series/spark`.
  Partial: signal bars and the phone bezel details are panel-drawn in
  the scene and only approximated by panel cues.
- L16 (same cheap server, more requests): `series/server` (560,435,
  scale_pct 88) + `series/user` cues (175,265 stepping down, radius
  28, two then four cues) each with a `series/flow` cue to the server +
  blocked-cost `series/server` ghost (845,435, state bad, scale_pct 78)
  with `series/cross` (radius 52). Expressible.
- L17Aa (Discord chip with activity bars): `series/chip` (label
  Discord, 540,360, 380x130, tone blue). The pulsing bars under it have
  no block: gap.
- L17Ab (Electron rewritten to Rust): `series/chip` cues (Electron
  275,445 tone bad struck at the Rust cue; Rust 805,445 tone ok) +
  `series/flow` (435,445 to 645,445) + `series/gear` (805,445,
  radius 34) before the Rust cue + `series/spark`. The strike through
  Electron is the strike gap.
- L17B (CTO: instant open): `series/browser` (410,345, 260x200, tone
  blue then ok) + two `series/flow` cues (160,445 to 400,445 and
  680,445 to 920,445) + `series/bar-compare` full-width track +
  `series/check` (735,360, radius 34) + `series/spark`. Expressible.
- L18 (3 programs collapse to 1, short path): three `series/chip`
  cues (215/540/865, y435) + two `series/flow` cues, then the merge
  (timed-cue approximation as in L10) to one `series/chip` (label
  Rust, 540,435, 360x148, tone ok) + two short `series/flow` cues
  (120,435 to 350,435 and 730,435 to 960,435) + `series/spark`.
  Partial: convergence motion (see L10).
- L19 (numbers on the site, comment card types speed): before the
  word cue, chart bars (no block: gap) + `series/flow` (470,435 to
  585,435) + `series/browser` (635,335, 250x200). After it, the dark
  comment card with avatar image and typing caret has no block: gap
  (media image plus typed text). Nearest pieces are `series/panel`
  (200,360, 680x152) and `series/spark`.
