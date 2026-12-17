# grade

Colour grading behind the Cutwright bridge (task P4.05): the `grade`
operation detects the input colour space (Rec.709, HLG, Apple Log),
bakes the technical base plus preset look into one LUT, encodes the
graded picture, and flags out-of-range skin luma as `CR-W3401`. The
`check` operation is the port of Studio's `grade_check.py`: regional
luma deltas between a preview and a final, with the JSON report and
optional waveform/vectorscope stills.

Behaviour notes:

- Apple Log linearises through Apple's published inverse curve and
  tone maps through AgX at the caller's exposure (the reel 11 night
  lesson of 2026-11-18: measure the face first, then lift in linear
  light). HLG uses the BT.2100 inverse OETF with a technical base and
  a long shoulder (2026-11-16). Rec.709 takes the look directly.
- The look is shared across kinds (correct, then style): series-kit
  S-curve, saturation around Rec.709 luma, warm midtone tint for skin.
- Apple Log grades get light 16-bit `hqdn3d` denoise before grading
  unless the preset forces it off (2026-11-04).
- `exposureStops` is linear-light exposure before the tone map and
  applies only to the HLG and Apple Log bases; Rec.709 input is
  already display-referred, so the value is ignored there. It is a
  whole-file scalar: one invocation grades one file (one shot), so
  shots needing different exposures are separate grade calls.
- A bare S-Log or V-Log hint (no Apple Log tag) is undetectable and
  fails with `CR-E3401` instead of silently grading as Rec.709.
- The numeric look (`saturation`, `sCurveGain`, `warmSkin`,
  `exposureStops`, `denoise`, `skinLumaMin`, `skinLumaMax`,
  `skinRegion`) is now reachable per preset: the preset `grade:`
  block carries the same values as optional snake_case keys
  (`saturation`, `s_curve_gain`, `warm_skin`, `exposure_stops`,
  `denoise`, `skin_luma_min`, `skin_luma_max`, `skin_region`) and
  the compiler passes through whichever keys a preset sets; keys a
  preset omits fall back to the node defaults (neutral look, skin
  range 0.15 to 0.75, centre-box skin region).
- The grade node declares an optional `matte` input port and this
  tool accepts the matching optional `matte` bridge input. Skin
  region precedence, identical in the TS node and this tool: an
  explicit `skinRegion` param wins when set; otherwise a wired
  matte supplies its head box; otherwise the centre box. When the
  matte supplies the region, it is re-derived at every sampled
  timestamp (10/50/90 percent), so camera drift cannot stale it;
  each `CR-W3401` finding stamps `regionSource` (`skinRegion`,
  `matte` or `centreBox`, plus `matteFallback` when an empty matte
  degraded to the centre box). The compiler's declared graph does
  not wire the port yet (matte runs after grade there); pipeline
  timing is P4.07/P4.08 work.
- Audio is preserved when the source carries it: an AAC stream is
  copied into the graded MP4, any other codec (for example the PCM
  a MOV camera records) is re-encoded to AAC, because copying
  MOV-native audio into MP4 can fail in ffmpeg's muxer.
- A preset `lut` path is read exactly as given by this tool; the
  compiler resolves a relative preset path against the edit folder
  before the node ever sees it, so the bridge never depends on its
  own working directory.
- Finding codes `CR-E3401`, `CR-E3402`, `CR-E3403`, `CR-W3401` and
  `CR-W3402` are registered in
  `packages/core/src/findings/registry.ts` with generated pages
  under `docs/findings/`.

Run the tests from `py/` with `uv run --project tools/grade pytest tools/grade/tests`.
