---
name: cutwright-grade
description: Use when grading or finishing footage in Cutwright: Rec.709, HLG or Apple Log input, LUTs, exposure and look values, skin checks, night looks, grain, halation, vignette, sharpen, blur and grade findings.
cutwright-version: '>=0.1.0'
---

# Cutwright grade

Use this skill when an edit needs colour grading or finishing treatments: grain, vignette, sharpen, halation or regional blur. Come back to the `cutwright` skill for core terms and the rest of the pack when the look is done or moves to another area.

The format playbook owns the creator's chosen look and taste; this skill holds generic craft and the guards.

## What to read

| Read                                                                                                                 | Use it for                                              |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| [../cutwright-presets/references/generated/preset-keys.md](../cutwright-presets/references/generated/preset-keys.md) | Exact preset keys for `grade.*` and `look.finish.*`.    |
| [../cutwright-spec/references/generated/spec-keys.md](../cutwright-spec/references/generated/spec-keys.md)           | Exact `edit.yaml` keys and the `overrides` shape.       |
| `cutwright schema preset`, `cutwright schema edit`                                                                   | The live JSON Schema when you need boundary truth.      |
| `formats/<creator>/<kind>/playbook.md`                                                                               | The format's look rules, chosen look and taste numbers. |
| [../cutwright-edit-reel/SKILL.md](../cutwright-edit-reel/SKILL.md)                                                   | The full reel flow that calls this skill.               |
| [../cutwright-debug/SKILL.md](../cutwright-debug/SKILL.md) and `docs/findings/<code>.md`                             | The exact fix for a finding code.                       |

## Live commands

These commands read schemas and example edits and change no files. Run them from `examples/` (or prefix paths with `examples/` from the repo root).

```bash
cutwright schema preset
cutwright schema edit
cutwright lint reel-min
cutwright preset explain demo/reel --key grade --workspace reel-min
```

## Steps

1. Read the live truth, the camera tags and the format's taste.
   - Read the edit, the resolved preset with `cutwright preset explain <creator>/<kind> --key grade --json`, the playbook's look rules and the ingest probe's tags: colour tags (primaries, transfer, space, range), HDR/Apple Log, rotation, frame rate and dimensions. Ingest does not expose ISO, shutter, bitrate or bit depth yet: read those from the source's camera metadata when present. Check `cutwright doctor --json` when the machine is unknown.
   - Read the tags before judging the picture: a soft, noisy source (for example ISO 55 at 10.8 Mbps HEVC) cannot be fixed by a stronger grade. Say so plainly and keep the grade gentle (2026-11-18). Never grade blind.
   - Done when you can name the source colour space, the tags that limit the picture, the effective `grade` values with their origin, and the playbook's chosen look.

2. Separate correction from look, and let the engine bake the base.
   - The grade node detects Rec.709, HLG and Apple Log (`grade.input: auto`; set `rec709`, `hlg` or `apple-log` explicitly when detection fails) and bakes the technical base plus look into one LUT: AgX from Apple Log linear, a BT.2100 HLG base with a real shoulder (not a flat Hable tone map), or the look alone for Rec.709. Unknown input fails with `CR-E3401`: set `grade.input` explicitly instead of guessing (2026-11-01, 2026-11-16, 2026-11-18).
   - `grade.exposure_stops` is linear-light exposure before the tone map, for HLG and Apple Log only and ignored for Rec.709, -6 to 6, one whole-file value. `grade.lut` is an optional `.cube` path resolved from the edit folder. `grade.look` has no built-in named looks today: leave it null and use the numeric look keys, because a non-null name fails `CR-E3403` and a missing LUT fails `CR-E3402`. `grade.skin_check` turns on the skin warning.
   - Compare exposures and looks on the same frames, lamps, windows and skin side by side, keeping the sky in windows and exposing takes at real exposure. For iPhone HLG start from the BT.2100 chain with exposure near 0.5 nominal; Hable flattened lights, a single flat grey LUT for every look was rejected, judge skin first, and stabilising did not help steady footage (2026-11-01, 2026-11-16). On night Apple Log measure the raw code values on the face first: a night face sat 4.4 stops under and needed about +4 stops linear before AgX; compare three exposures on five key frames and soften the black crush instead of grading a crushed toe (2026-11-18, 2026-11-04).
   - Done when the base is honest, the look is a deliberate layer, and every candidate was judged on the same frames at real exposure.

3. Judge skin and the phone first.
   - Keep the face the hero: on a phone a dark stylised look that keeps the face within about -0.45 stop of the main look still reads; -0.75 stop read dim (2026-11-18). Start from gentle values: saturation around 0.9 to 1 (down about 10 percent), a gentle S curve around 1.1, a small `warm_skin` and no blue push (undated EP1). The playbook owns the exact look numbers.
   - `grade.warm_skin` warms midtones (skin) without pushing blue; `grade.saturation` and `grade.s_curve_gain` are 0 to 3 multipliers with 1 neutral. Judge every look on faces first at 1:1 crops of the hardest frames and in motion, not only at phone size; keep highlight clipping off foreheads and cheeks and avoid grey-green or overly red skin (2026-11-18, 2026-11-16, 2026-11-27).
   - The skin check measures luma on the face and warns `CR-W3401` outside `grade.skin_luma_min` to `grade.skin_luma_max` (defaults 0.15 to 0.75, min at or below max). It measures `grade.skin_region` when set, else a wired matte's head box, else the centre box. Fix a warning by correcting exposure or look, or by setting `skin_region` to the real face; never widen the range without a reason (2026-11-18).
   - On bright-room HLG judge warmth and brightness, not only clipping: a small negative `exposure_stops` (a bright-room test used -0.35 EV) and a small `warm_skin` (a 5400 K warm shift at half strength in the original test) are the available controls, and there is no separate Kelvin key today; the exact recipe is playbook taste (2026-11-27).
   - Done when the face passes the skin check, reads naturally on a phone, and clips nowhere unintended.

4. Keep night and noisy footage gentle.
   - `grade.denoise` is `auto` (on for Apple Log only), `on` or `off`; the built-in path is a light 16-bit `hqdn3d` before the grade. Measure the face, not the frame average, and denoise before the LUT so a lift bakes in no extra noise; nlmeans is 8-bit only (2026-11-04). Keep the denoise light: heavy denoise smeared the talking face, a DIS motion-compensated average did not ghost, and neural denoise such as FastDVDnet softened skin while DIS kept the sky steadier; neural denoise is not part of Cutwright's grade path (2026-11-18, 2026-11-19). Test any denoise change on separate warm and cold shots at 1:1 and in motion.
   - Dropping denoise, sharpening compression mush or pushing skin grey-green or red made a night grade worse (2026-11-18). Choose light luma denoise with stronger chroma and a gentle look; grain belongs in the finishing look through `look.finish.grain_strength` with a fixed `grain_seed`, planted in luma so dark skies do not band, never added to hide noise (2026-11-04, 2026-11-18).
   - Done when noise is controlled without waxy skin, dark skies do not band, and two runs of the same params give the same grain.

5. Add finishing treatments through `look.finish`.
   - Change one treatment at a time; any `look.finish` key makes the finish node run after the grade and before the base and compositor. Keys: `grain_strength` 0 to 1, `grain_seed` integer 0 to 2147483645, `vignette_strength` 0 to 1, `sharpen_amount` 0 to 1, `halation_strength` 0 to 1 with `halation_radius_px` 0 to 150, and regional blur `blur_region` `{x, y, width, height}` in frame fractions with `blur_sigma_px` above 0 to 150 and `blur_feather_px` 0 to 150. Strengths are 0 (off) to 1. The node applies regional blur, halation, sharpen, vignette and grain, then encodes; audio is copied and the grain is seeded and deterministic.
   - Keep halation, vignette and sharpen restrained so they do not swallow captions or the face; check the assembled picture, not only the treatment stills. Sharpening cannot restore detail lost at the shoot.
   - Done when each treatment has a reason and a still pair, the look is deterministic, and captions stay readable.

6. Act on notes with one change at a time.
   - Judge looks on 1:1 face crops of the hardest frames and on the final in motion. When answering a grade note, start from the chosen look and change one thing, show it in motion side by side with the previous version, and record the version and note; do not present unrelated new looks as the fix (2026-11-18).
   - Keep tried recipes in the format playbook as a new playbook version with its source and evidence, not in a skill or one edit's overrides. A format-wide value belongs in the creator preset; a one-edit exception belongs in the edit's `overrides` (see `cutwright-presets`).
   - Done when the note names what changed, the side-by-side proves it, and the chosen look stayed the base.

7. Run the guards and record missing capability.
   - `cutwright lint <edit> --json` catches schema and compiler problems (`CR-E1101` unknown key, `CR-E1104` invalid value). `cutwright run <edit> --json` (or `--from grade`) runs grade and finish, `cutwright plan <edit> --json` shows whether the finish node ran, and `cutwright qa <edit> --json` checks export QA. Fix the preset or data; never loosen a skin range or colour check to pass.
   - Finding codes: `CR-E3401` unknown input colour, `CR-E3402` missing LUT, `CR-E3403` unknown named look, `CR-W3401` skin luma outside range, `CR-W3402` region luma moved past the check maximum when the grade check compares preview and final. Read `docs/findings/<code>.md` or use `cutwright-debug`.
   - Current limit: grade and finish are whole-file. Grading the person and background apart (background darker and less saturated, practical lights kept) has no masked-region key today; the matte only supplies the skin region. Do not invent keys; record the gap with `cutwright report missing "<text>" --edit <edit>` (2026-11-18).
   - On a server, change the look only in the station's allowed files through `cutwright-actions`; a person approves every station and an agent never approves.
   - Done when lint, run and QA report no grade or finish findings, the skin check passes, and the plan shows the intended grade and finish nodes.

## Reference

- **Grade keys.** `grade.input` `auto|rec709|hlg|apple-log`; `grade.lut` `.cube` path or null; `grade.look` null (no built-ins); `grade.skin_check` boolean; `saturation` 0 to 3 (1 neutral); `s_curve_gain` 0 to 3 (1 neutral); `warm_skin` 0 to 1 (0 off); `exposure_stops` -6 to 6 (HLG and Apple Log only); `denoise` `auto|on|off`; `skin_luma_min` (0.15) and `skin_luma_max` (0.75) 0 to 1; `skin_region` `{x, y, width, height}` in frame fractions.
- **Finish keys (`look.finish`).** `grain_strength`, `grain_seed`, `vignette_strength`, `sharpen_amount`, `halation_strength`, `halation_radius_px`, `blur_region`, `blur_sigma_px`, `blur_feather_px`.
- **Findings.** `CR-E3401` to `CR-E3403` input, LUT, look; `CR-W3401` skin luma; `CR-W3402` regional luma delta; `CR-E1101` to `CR-E1104` schema key or value; `CR-E8001` CLI usage; `CR-E9114` ffmpeg missing (run `cutwright doctor --json`).

## Never

- Grade blind from a thumbnail or a frame average without checking the face and the camera tags.
- Apply a log LUT to display-referred footage, stack LUTs without saying in what order, or set `grade.look` to an invented named look.
- Widen `skin_luma_min` or `skin_luma_max`, or turn `skin_check` off, to pass a warning; fix exposure, look or `skin_region`.
- Hide noise with grain or sharpening, or add neural denoise that softens skin.
- Invent a masked-region key or any key not in `cutwright schema preset`; report the missing capability.
- Put creator taste or a one-creator recipe in a skill; it goes in the format playbook.
- Print a secret value; refer to secrets by name and location only.
- Approve a station or a format proposal as an agent.

## Next

- Read `../cutwright-review/SKILL.md` for stills, 1:1 crops, playback and final QA.
- Read `../cutwright-debug/SKILL.md` when a command fails or a finding is unclear.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-edit-reel/SKILL.md` for the full editing flow; `../cutwright-presets/SKILL.md` and `../cutwright-spec/SKILL.md` for keys and layers.
- `../cutwright-sound/SKILL.md` for mix and loudness, `../cutwright-graphics/SKILL.md` for the assembled look, and `cutwright-actions` for server changes.
