---
name: cutwright-spec
description: Use when writing, reviewing or fixing a Cutwright edit.yaml or external segments file: sources, script, takes, segments and shots, markers, captions, cues, sound, export, chapters, overrides and lint findings.
cutwright-version: '>=0.1.0'
---

# Cutwright edit spec

Use this skill to write or fix an edit spec (`edit.yaml`) for a reel, story or YouTube edit. Come back to the `cutwright` skill for core terms and the rest of the pack, and use `cutwright-edit-reel` or `cutwright-edit-story` for the full editing flow.

The schemas are the single source of truth. This skill teaches structure, worked examples and checks; it does not copy the key list.

## What to read

| Read                                                                                              | Use it for                                                                                                  |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [references/generated/spec-keys.md](references/generated/spec-keys.md)                            | Every `edit.yaml`, cue and script key, type, required field, default and bound, generated from the schemas. |
| [references/generated/preset-keys.md](../cutwright-presets/references/generated/preset-keys.md)   | Preset key paths that `preset` and `overrides` address.                                                     |
| `cutwright schema edit`, `cutwright schema cues`, `cutwright schema preset`                       | The live JSON Schema when you need boundary truth.                                                          |
| `../cutwright-captions/SKILL.md`, `../cutwright-graphics/SKILL.md`, `../cutwright-sound/SKILL.md` | Rules for caption overrides, cues and blocks, and sound sections.                                           |
| `../cutwright-debug/SKILL.md` and `docs/findings/<code>.md`                                       | The exact fix for a finding code.                                                                           |

```bash
cutwright schema edit
cutwright schema cues
```

## Steps

1. Start from the live schema and the edit folder.
   - For a new edit run `cutwright new reel <creator> <slug>` or `cutwright new story <creator> <slug>`. It scaffolds the folder, `edit.yaml`, `script.yaml` and, when missing, a creator preset extending the matching built-in base.
   - Read `cutwright.workspace.yaml`, the edit's `edit.yaml`, its `script.yaml` and the generated spec key reference before adding a key. Pass `--workspace <dir>` when outside the workspace tree.
   - Done when every key you plan to write exists in the live schema and every relative path resolves from the edit folder.

2. Write identity, inputs and takes.
   - Set `version: 1`, `kind` (`reel`, `story` or `youtube`), `preset` as `<creator>/<kind>`, a non-empty `title`, and `sources` with ids such as `A` and paths relative to the edit file.
   - Add `script` when the edit has numbered lines. Reels use `takes: {from: auto}` and later `choices: edit/choices.json`; stories may omit `script`, `takes` and `choices`.
   - Record every non-footage asset in `asset_sources` with path, kind, licence, author and credit. `export` lists profile names such as `reel`, `story` or `youtube`, or `{preset: <name>}` entries.
   - Done when every source id is used or named, every referenced file is inside the edit folder, and every non-footage asset has a source record.

3. Write segments, shots and markers.
   - Put `segments` inline or in a file path such as `edit/segments.yaml`. The file holds a list with the same segment shape and must be a regular file inside the edit folder.
   - Write all edit times as seconds at this boundary: segment `in` and `out`, `skip_before_s`, `skip_after_s`, `expect`, shot `at` and marker `at` are source seconds. `chapters[].at` is output-timeline seconds. The compiler converts to frames once.
   - Give each segment a stable id. Use `setup` for setup footage, `expect` to pin a settled edge, and `shots` for camera layout changes (`F` or `S` from the preset layouts) and zoom (`1.0` is no zoom). Keep marker names stable because cues anchor to them.
   - `chapters` is allowed only when `kind: youtube`; the list is non-empty, starts at `0` and strictly increases.
   - Done when segment ids are unique, every source id exists, every time matches its key's frame of reference, and every shot layout exists in the preset.

4. Place captions, cues and sound.
   - `markers` are named source-second points. A cue `at` needs exactly one anchor kind: `word` with a `segment` (plus optional `occurrence`), `segment` (plus optional `segmentEnd: true`), absolute timeline `frame`, absolute timeline `seconds`, or `marker`. Give each cue one block, one layer (`back`, `front`, `wall` or `full`) and block variables in `vars`.
   - `captions.overrides` is keyed by segment id. Each value is a list of `[wordCount, text, options?]` groups; `wordCount` is the number of spoken words assigned to that group, not the segment total, and `options.highlight` maps a word to a preset swatch name. The segment override groups' word counts must sum to the segment's spoken word count; the captions node raises `CR-E5301` during run/check when they do not.
   - `sound.bed` names the music path and optional `[from, to]` section in seconds. `sound.sfx` entries carry `at`, `sound` and `gain_db`. Use the caption, graphics and sound skills for the craft behind these values.
   - Done when every cue anchor resolves to a word, segment, frame, second or marker, and every caption and sound value passes lint.

5. Use `overrides` only for a one-edit exception.
   - `overrides` is a partial preset merged last over the resolved preset, keyed like preset sections (for example `sound.master.lufs`). Format-wide values belong in the creator preset; see `cutwright-presets`.
   - Prefer changing only the exact leaf. Arrays and scalars replace the inherited value; objects merge key by key; `null` deletes an inherited key except at `grade.lut` and `grade.look`, where `null` is the value "none".
   - Done when each override is a single-edit reason and its effective value is confirmed through `cutwright preset explain` plus the edit overrides in `lint` and `plan`.

6. Lint and fix every finding at its location.
   - Run `cutwright lint <edit> --json`. Findings are sorted by file and line and carry a code, message, hint and location. Fix errors before any heavy work; warnings do not fail the command.
   - Common schema codes: `CR-E1001` invalid time, `CR-E1101` unknown key, `CR-E1102` wrong type, `CR-E1103` missing required value, `CR-E1104` invalid value, `CR-E1105` YAML syntax, `CR-E1106` environment expansion not allowed in an edit. Text and caption guards include `CR-E5201` and `CR-E5202`; `CR-E5301` is a run-time guard raised by the captions node during run/check, not by lint.
   - Never add a key that is not in `cutwright schema edit`; stop and report the missing capability instead. Never widen an `expect` range or suppress a guard to pass.
   - Done when `cutwright lint <edit> --json` exits 0 with no error findings.

7. Read back the effective spec before planning.
   - Run `cutwright preset explain <creator>/<kind> --json` (add `--key <keyPath>` for one subtree) to confirm the preset values and origins your edit relies on.
   - Run `cutwright plan <edit> --explain --json` to compile the spec into nodes and catch cross-reference errors before a run.
   - Done when lint, preset explanation and plan exit 0 and the planned nodes match your intent.

## Worked examples

A reel edit with shots, a caption override, a cue, sound and one override:

```yaml
version: 1
kind: reel
preset: creator/reel
title: Worked reel example
sources:
  - { id: A, path: footage/reel.mov }
script: script.yaml
takes: { from: auto }
segments:
  - id: L01
    source: A
    in: 0.0
    out: 3.2
    expect: { in: 0.0, out: 3.2 }
    shots: [{ at: 0.0, layout: F, zoom: 1.0 }, { at: 2.0, zoom: 1.1 }]
  - { id: L02, source: A, in: 4.0, out: 8.4, skip_before_s: 0.1 }
captions:
  overrides:
    L02: [[3, 'seventy to fourteen', { highlight: { fourteen: brand } }]]
cues:
  - block: series/counter
    at: { word: seventy, segment: L02 }
    layer: back
    vars: { from: 70, to: 1400 }
sound:
  bed: { path: audio/music/bed.wav, section: [32.0, 64.0] }
  sfx:
    - { at: { segment: L01 }, sound: click-soft, gain_db: -18 }
export: [reel]
overrides: { sound: { master: { lufs: -15 } } }
```

A story edit whose segments live in `edit/segments.yaml`:

```yaml
version: 1
kind: story
preset: creator/story
title: Worked story example
sources:
  - { id: A, path: footage/story.mov }
segments: edit/segments.yaml
markers: [{ name: reveal, at: 2.0 }]
export: [story]
```

The segments file holds the same shape as an inline list:

```yaml
- id: L01
  source: A
  in: 0.0
  out: 4.2
```

## Never

- Add an unknown key, or write a key that only looks like a schema field. Read the generated reference or `cutwright schema edit`.
- Put frame numbers where a key takes seconds, or output seconds where a key takes source seconds.
- Reference a script, choices or segments file outside the edit folder, through a symlink or as a non-regular file.
- Copy a whole preset into `overrides`; override only the changed leaves.
- Relax a lint or guard to pass; fix the data or upstream source.
- Name a creator, company or private path in a generic example.

## Next

- Read `../cutwright-presets/SKILL.md` when the change belongs in a preset or format file instead of one edit.
- Read `../cutwright-edit-reel/SKILL.md` or `../cutwright-edit-story/SKILL.md` for the full editing flow.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-captions/SKILL.md`, `../cutwright-graphics/SKILL.md`, `../cutwright-sound/SKILL.md` for the sections those skills own.
- `../cutwright-debug/SKILL.md` and `docs/findings/<code>.md` for finding details.
