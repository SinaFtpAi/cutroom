---
name: cutwright-graphics
description: Use when choosing, placing, styling or motion-designing graphics in a Cutwright edit: picking blocks from the block pack, writing cues in edit.yaml, applying look craft, checking cues and rendered pages, or making a new block with blocks new and the Cutwright runtime helpers.
cutwright-version: '>=0.1.0'
---

# Cutwright graphics

Use this skill when an edit needs graphics or motion: decide whether a moment earns a graphic, choose a block, place its cue, and fix the look. Come back to the `cutwright` skill for core terms and the rest of the pack.

The format playbook owns the creator's taste: palette, density, layout, sizes, motion style and rules such as "no words on cards". This skill holds generic craft and guards. A guard beats the playbook, the playbook beats generic defaults, and creator taste never goes into a skill or a generic block.

## What to read

| Read                                                                   | Use it for                                                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [references/look-craft.md](references/look-craft.md)                   | Restraint, hierarchy, layout clearances, colour, motion and phone-size checks.                               |
| [references/cues.md](references/cues.md)                               | Cue shape, anchors, layers, durations, variables, cue QA and finding fixes.                                  |
| [references/block-packs.md](references/block-packs.md)                 | Built-in, workspace, registry and extension packs; preset block filter, palette and choosing a block.        |
| [references/making-blocks.md](references/making-blocks.md)             | Making a new block with `blocks new`, manifest, native variables, deterministic drawing and runtime helpers. |
| `formats/<creator>/<kind>/playbook.md`                                 | The creator's taste for this format. Read the look and graphics sections before planning any cue.            |
| `cutwright schema block`, `cutwright schema cues`                      | The live schema for a block manifest and for cues.                                                           |
| `cutwright schema preset`, `cutwright preset explain <creator>/<kind>` | The effective `graphics.blocks`, `graphics.palette` and `graphics.safe_zone` values and their origin layer.  |
| `../cutwright-captions/SKILL.md`                                       | Caption text, RTL, Persian rules and any on-screen text that captions own.                                   |
| `../cutwright-blocks/SKILL.md`                                         | HyperFrames contract, runtimes, registry search and add, `blocks check`, `blocks dev` and block catalogue.   |
| `../cutwright-debug/SKILL.md` and `docs/findings/<code>.md`            | The exact fix for a finding code.                                                                            |

## Live commands

These commands read schemas and the block catalogue and change no files.

```bash
cutwright schema block
cutwright schema cues
cutwright blocks list
```

## Steps

1. Read the format's taste and the live limits.
   - Read the edit's `cues` and `markers`, the format playbook's look section, and the effective preset values for `graphics.blocks`, `graphics.palette` and `graphics.safe_zone`. Run `cutwright blocks list` to see blocks, layers, variables and source.
   - Separate taste from guards: creator words, palette, layout, density and sizes come from the format playbook and preset; generic craft and registered findings come from this skill and Cutwright.
   - Done when you can name the format's look rules, palette tokens, safe zone, admitted blocks and the exact cue layer for every planned moment.

2. Decide whether a moment earns a graphic.
   - Default to no graphic; most lines carry none. Draw costs, changes, comparisons, structure or feelings, not nouns. If a card or graphic only repeats what the caption already says, cut it (2026-10-28).
   - Keep the face sharp and uncovered, the main subject and the default hero. Never cover the face, the hands or the action (2026-11-14), and never replace the face mid-sentence with a full-frame graphic unless the playbook explicitly asks (2026-11-27).
   - Start the hook as a visible state on frame 0, not an entrance. One picture or idea per block; clear subjects and no repeated lines (2026-10-27).
   - Done when every planned cue has a one-line reason tied to a spoken word, cut or idea, and unplanned decoration is removed.

3. Choose a block from the pack.
   - Follow [references/block-packs.md](references/block-packs.md). Prefer an existing block whose purpose, layers, duration and variables fit, and check the manifest variables and defaults before writing a cue.
   - Use the format `graphics.palette` as the single source of colour; if no brand colours are known, keep the palette in one place and say so in the hand-off (2026-11-27).
   - A missing block is a block-work decision, not permission to write code in a reel folder (constitution C1). Install a registry block with `cutwright blocks add <name>`, or make a new block with `blocks new` following step 7.
   - Done when every cue's block is admitted by the preset block filter, allows the cue layer and has a value or default for every variable.

4. Place the cue and set its variables.
   - Follow [references/cues.md](references/cues.md). A cue names one `block`, exactly one `at` anchor, one `layer` and `vars`; anchors prefer the exact spoken word in its segment, with `occurrence` when the word repeats. Use `segment`, `marker`, `frame` or `seconds` only when no word carries the moment.
   - Anchor first props so they are already on screen on the line's first frame, and let containers change size on the cut, not by growing over their contents (2026-11-19). A prop behind the head appears on the word that names it and leaves at the cut; never park a logo across unrelated face shots (2026-11-11).
   - Cue duration comes from the block manifest: `duration.min_s` and `duration.default` (seconds or `until_segment_end`). There is no end key on a cue; shorten or split with another block or sequential cues, or set `enabled: false`.
   - Keep creator text to what was said or to facts in the brief and sources. No invented facts, numbers, cities or emoji unless the playbook asks; no em dash or en dash (`CR-E5202`). Follow `cutwright-captions` for Persian, RTL and digit rules.
   - When the picture matches a real on-screen sound, anchor the cue and its `sound.sfx` entry to the same word or frame (2026-11-14).
   - Done when `cutwright lint <edit> --json` exits 0 for the edit, `cutwright check <edit> --json` reports no cue findings, each cue resolves inside its manifest duration minimum, word anchors sit within one frame of their word, and same-layer cues do not overlap.

5. Apply the look and motion craft.
   - Follow [references/look-craft.md](references/look-craft.md): one thing moves at a time, critically damped motion with no bounce by default, materialize in 6 to 10 frames, leave in about 8 frames, and keep something alive with a slow drift or callback move instead of a frozen or long static page (2026-11-16).
   - Stay inside the safe zone and clear of the face and hands. Keep graphics flat and crisp: no pseudo-3D, no type on or behind room objects, no props off the band edge or with small monospace labels unless the playbook allows a real modelled prop (2026-12-08, 2026-11-27).
   - Judge the edit at 360 px phone width and on 2x crops for hand and text clearance (2026-10-21); verify every changed scene at 1:1 band resolution before a full render (2026-11-27).
   - Done when rendered stills at phone width and on 2x crops pass the playbook rules and look-craft, with no open overlap, contrast, clearance or overflow defect.

6. Run the graphics guards and fix causes.
   - `cutwright check <path> --json` runs lint, resolves every cue against block manifests and the timeline, generates layer pages and audits rendered frames. Cue resolution codes: `CR-E6101` variable mismatch, `CR-E6105` unresolvable anchor, `CR-E6106` duration rule, `CR-E6110` unknown block, `CR-E6111` disallowed layer. Page audit codes: `CR-E7501` text overflow, `CR-E7502` element outside the safe zone, `CR-E7503` low contrast, `CR-E7504` Persian run order, `CR-E7505` caption overlap, `CR-E7506` missing font. Add `--at <seconds|fN>` for extra frames and `--snapshots` for audit stills.
   - `cutwright lint <path> --json` catches schema, reference and text problems before the browser session; `cutwright run <path>` resolves cues again in the cues node.
   - Cue QA guards are `CR-E6107` same-layer overlap, `CR-E6108` crop outside the safe area and `CR-E6109` word timing; keep cues inside one frame of the word, non-overlapping on a layer and inside the safe area. Use `cutwright stills <path> --at cut --at anchor --json` for visual checks.
   - For a made block, `cutwright blocks lint` and `cutwright blocks check <name>` must be clean. Fix the cue, block or preset value; never patch rendered output or weaken a check.
   - Done when lint and check report no error findings for the edited cues, any QA run passes, and blocks lint and check are clean for edited blocks.

7. Make or change a block only for a new capability.
   - Follow [references/making-blocks.md](references/making-blocks.md) and `cutwright-blocks`. Run `cutwright blocks new <group>/<name>` to scaffold a block in the workspace pack; the reserved `registry` group is refused, so use `cutwright blocks add <name>` for registry items.
   - Write the manifest (`block.yaml`) and a deterministic HyperFrames composition that binds variables through native HyperFrames bindings only, never `window.__CUTWRIGHT__.vars`. Use the Cutwright runtime helpers where they help and guard them for standalone preview.
   - A new device goes to the owner as a few stills or a 10 s test first and enters only after a yes (2026-11-27). The new look stays inside the format and palette, never a new format.
   - On a server, change format knowledge only through a proposal with evidence and the owner's yes, and change engine blocks only through Cutwright's normal development flow with review and a regression test. An agent never approves a station or proposal.
   - Done when the scaffold passes `blocks lint` and `blocks check`, a cue using it renders with each variable set, stills pass the look checks, and the owner approved a new device where needed.

## Reference

- **Block shape.** A block is a folder holding `block.yaml` (version 1, name `<group>/<name>`, description, layers, duration, typed variables, optional `safe_zone` and `sounds`, `composition`) and its composition file. A manifest name must match its folder path.
- **Layers.** `back` renders behind the person, `front` over everything, `wall` in the room layer, and `full` drops the person for a full-frame moment. A cue layer must be in the block manifest's `layer` list (`CR-E6111`).
- **Variable types.** `string`, `number`, `boolean`, `enum` (with `values`), `color` and `media` (a media-store hash, never a path). A variable without a default is required in every cue (`CR-E6101`).
- **Sizing and safe area.** A reel is 1080 by 1920 at 30 fps by default; the preset `format` sets size and rate. The reel safe area is x 60 to 1020 and y 240 to 1620 (`REEL_SAFE_AREA`); other export presets have their own safe zones. Keep all text and key shapes readable inside them.
- **Taste lives in the format.** "No words on cards", a fixed palette, a band layout, zoom levels, exact type sizes and which graphic types exist are format playbook rules, not skill rules.

## Never

- Write a creator's taste into a skill, a generic block or a built-in default; keep it in the format playbook and preset.
- Place a graphic over the face or gesturing hands, or cut the face away mid-sentence for a graphic unless the playbook asks.
- Use pseudo-3D, fake code or terminals, blur-as-depth, type on or behind room objects, or props off the band edge.
- Add invented facts, numbers, cities or emoji to cue text; put an em dash or en dash in user-visible text.
- Copy a registry install outside `blocks/registry/`, edit generated stage files, or suppress or loosen a check.
- Write one-off code in a reel folder; a new capability lands as a block in a pack with tests.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-blocks/SKILL.md` for the HyperFrames contract, runtimes, registry search and add, `blocks check` and `blocks dev`.
- Read `../cutwright-edit-reel/SKILL.md` or `../cutwright-edit-story/SKILL.md` to fit cue work into the edit flow.
- Read `../cutwright-review/SKILL.md` to judge stills, contact sheets, review notes and the final.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-captions/SKILL.md` for caption text, RTL and Persian rules; `../cutwright-spec/SKILL.md` for edit keys; `../cutwright-presets/SKILL.md` for preset graphics and palette values.
- `../cutwright-sound/SKILL.md` for sound effects and mix; `../cutwright-debug/SKILL.md` for finding fixes; `../cutwright-develop/SKILL.md` for changing Cutwright itself.
