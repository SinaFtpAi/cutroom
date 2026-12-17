---
name: cutwright-presets
description: Use when working on Cutwright presets, formats, playbooks, rubrics or golden sets: inherit and layer preset values, explain where each effective value came from, and keep format taste in format files.
cutwright-version: '>=0.1.0'
---

# Cutwright presets and formats

Use this skill when you work on a preset or a format's files. Come back to the `cutwright` skill for core terms and the rest of the pack.

A **format** is one creator and kind (`<creator>/reel`, `<creator>/story` or `<creator>/youtube`). Its numbers live in `presets/<creator>/<kind>.yaml`; its words and taste live in `formats/<creator>/<kind>/`. Keep generic craft in skills and one creator's taste in that creator's format files.

## What to read

| Read                                                                       | Use it for                                                                                                                    |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [references/generated/preset-keys.md](references/generated/preset-keys.md) | Every preset key, type, required field, default and allowed value, generated from the schema. Read the key before setting it. |
| `cutwright schema preset`, `cutwright schema workspace`                    | The live schema when you need the exact JSON Schema at the boundary.                                                          |
| `../cutwright-spec/SKILL.md`                                               | Edit `edit.yaml` keys, `preset` selection and per-edit `overrides`.                                                           |
| `../cutwright-debug/SKILL.md` and `docs/findings/<code>.md`                | The exact fix for a preset finding code.                                                                                      |

## Live schema commands

Each command prints the JSON Schema of one user file kind and changes no files.

```bash
cutwright schema preset
cutwright schema workspace
```

## Steps

1. Identify the format and the layer that owns the change.
   - Read `cutwright.workspace.yaml` for `paths.presets` and `paths.blocks`, then read `presets/<creator>/<kind>.yaml`, its parent chain and `presets/base/<kind>.yaml` for the built-in base.
   - Read `formats/<creator>/<kind>/playbook.md`, `rubric.md`, `golden.yaml` and `examples/` when the change is about taste, a station rule or the approved bar.
   - Decide the owner: built-in base values are Cutwright engine defaults; the creator preset owns format-wide values; an edit's `overrides` owns one-edit exceptions; format files own the creator's taste and examples.
   - Done when you can name the exact layer that should change and the layers it inherits from.

2. Write a valid preset layer.
   - A layer file needs `version: 1`; `extends` names a built-in base (`base/reel`, `base/story` or `base/youtube`) or another workspace preset as `<creator>/<kind>`. Every other section is a partial layer validated by `cutwright schema preset`.
   - Set `creator.id` in the creator preset; a creator preset without identity cannot compile an edit. `cutwright new` creates a starter preset from the template only when the workspace has none, and never overwrites an existing preset.
   - Any key outside the schema fails `CR-E1101`; a resolved preset missing a required leaf fails `CR-E1103` and an invalid resolved value fails `CR-E1104`. A chain cycle fails `CR-E1201`, a missing parent fails `CR-E1202` and a malformed `extends` value fails `CR-E1203`.
   - Done when `cutwright preset explain <creator>/<kind> --json` resolves and reports no findings.

3. Apply the inheritance and merge rules.
   - Layers run parent first, whatever order the files are found in: each `extends` parent applies before its child. A chain may cross base presets and workspace presets.
   - Merge keys by key: plain objects merge recursively; arrays and scalars replace the inherited value; `null` deletes the inherited key; an absent key leaves the inherited value untouched. `grade.lut` and `grade.look` are nullable values, so `null` there means "none", not "delete".
   - An edit's `overrides` merge last as a layer named `edit`. Delete only optional inherited keys; deleting a required leaf makes the resolved preset fail `CR-E1103`.
   - Done when you can show which inherited leaves merge, which replace and which delete for your change.

4. Explain before and after the change.
   - Run `cutwright preset explain <creator>/<kind> --json` for every effective leaf with its value and origin layer name (`base/<kind>`, `<creator>/<kind>` or another workspace preset name); the standalone command explains the named preset layers, while `cutwright lint` and `cutwright plan` add an edit's `overrides` as origin `edit`.
   - Add `--key <keyPath>` for one leaf or subtree, for example `sound.master` or `format.fps`. An unknown key fails `CR-E1101` with the nearest suggestions; a missing preset fails `CR-E1202`; a malformed preset name is a usage error `CR-E8001`.
   - Done when every changed leaf shows the expected value and origin, and unrelated leaves keep their previous origins.

5. Change the smallest value at the right layer.
   - Read the target key in the generated reference and compare it with the effective value from `explain`. Change the creator preset for a format-wide value, and an edit's `overrides` only for a one-edit exception.
   - Leave built-in base presets alone unless the task is changing Cutwright itself; use `cutwright-develop` for engine defaults.
   - For a value that comes from a node engine choice (`nodes.<kind>`), read `CR-E1210` to `CR-E1214` before editing the engine, device or node key.
   - Done when `cutwright preset explain` shows the expected origin, and `cutwright lint <edit> --json` is clean for every edit that uses the preset.

6. Keep format words in the format folder.
   - `formats/<creator>/<kind>/playbook.md` holds plain-word rules grouped by station, each with its source or date; a station agent reads the section for its station instead of guessing taste.
   - `formats/<creator>/<kind>/rubric.md` holds the per-station rubric the judge scores against; `golden.yaml` lists approved edits that set the bar, each with one line on why; `examples/` holds short approved extracts such as a caption list or cut list.
   - Keep generic craft rules in skills, never a creator's taste. On a server, change format knowledge only through a proposal and the owner's decision (`cutwright-actions`, constitution C14); an agent never approves one.
   - Done when the rule, rubric item or example sits in the format folder that owns it and carries its evidence or reason.

## Worked examples

A creator reel preset that extends the built-in base and changes one nested value and one array:

```yaml
version: 1
extends: base/reel
creator:
  id: creator
sound:
  master:
    lufs: -15
captions:
  words: [2, 4]
```

A two-step workspace chain where each layer owns one leaf of `sound.master`:

```yaml
# presets/team/story.yaml
version: 1
extends: base/story
creator:
  id: team
sound:
  master:
    true_peak: -2
```

```yaml
# presets/creator/story.yaml
version: 1
extends: team/story
creator:
  id: creator
sound:
  master:
    lufs: -16
```

The explanation for `cutwright preset explain creator/story --key sound.master` shows which layer set each leaf:

```text
sound.master.limiter: 0.89 (base/story)
sound.master.lufs: -16 (creator/story)
sound.master.true_peak: -2 (team/story)
```

An edit using that preset can override one leaf for that edit only:

```yaml
overrides:
  sound:
    master:
      lufs: -14
```

In `cutwright lint` and `cutwright plan`, that leaf's origin becomes `edit`; the other leaves keep their preset origins.

## Never

- Add a key that is not in the generated preset reference or `cutwright schema preset`.
- Put a format-wide change in one edit's `overrides`, or a one-edit exception in the creator preset.
- Change a built-in base preset to fix one creator's format.
- Delete a required leaf with `null` or widen a bound to pass a finding.
- Put a creator's name, company, handle or private path in a generic skill or example.
- Approve a format proposal or a station as an agent.

## Next

- Read `../cutwright-spec/SKILL.md` to use the preset in `edit.yaml` or add per-edit `overrides`.
- Read `../cutwright-edit-reel/SKILL.md` or `../cutwright-edit-story/SKILL.md` to run the format's full editing flow.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-actions/SKILL.md` for server format versions and proposals, `../cutwright-develop/SKILL.md` for engine changes.
- `../cutwright-debug/SKILL.md` and `docs/findings/<code>.md` for finding details.
