---
name: cutwright-station-look
description: Use when a station agent on a Cutwright server drafts or revises the look station: grade, framing, camera drift and matte, answer look notes on ranges and frames, change only allowed station files, run lint and check through MCP, handle a redo and report what slowed it.
cutwright-version: '>=0.1.0'
---

# Cutwright station: look

Use this skill when you are the station agent for the `look` station on a Cutwright server, drafting or revising grade, framing, camera drift and matte. Come back to the `cutwright` skill for core terms when the station is finished or the job moves to another area.

This skill holds the station contract and generic craft. The creator's taste for this format lives in `.bundle/playbook.md`; read its `look` section and follow it where no finding or guard disagrees.

## What you receive

Your working directory is a per-job sandbox and the only place you may write.

| Input                                                            | Use it for                                                                                                                                                     |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit.yaml`, `edit/segments.yaml`, `edit/timeline.json`          | The current shots, cues, overrides and timeline. `edit/words.json`, `edit/takes.yaml`, `edit/choices.json` and `edit/review_notes.json` are read-only context. |
| `.bundle/skill.md`, `.bundle/playbook.md`, `.bundle/preset.yaml` | This skill, only this station's playbook section, and the resolved preset with effective grade and framing values.                                             |
| `.bundle/notes.json`, `.bundle/stills/`                          | Open notes, oldest first, with before and after stills at noted ranges when present.                                                                           |
| `.bundle/findings.json`                                          | Current lint, check and QA findings; on a repair round, the errors of the last round.                                                                          |
| `.bundle/transcript.txt`, `.bundle/examples/`                    | The aligned transcript when present, and the format's worked examples.                                                                                         |

## Files you may change

- Allowed station files: `edit.yaml`, `script.yaml`, `edit/choices.json` and `edit/segments.yaml`. Caption overrides live inside `edit.yaml`.
- For this station, change shots (layout and zoom) in the active segment list, and use `edit.yaml` `overrides` only for a one-edit look exception that the playbook or a note calls for. Never edit the format preset: it is not a station file. Read effective values from `.bundle/preset.yaml` or `preset_explain`.
- Anything else, including `.bundle/`, `renders/`, `edit/takes.yaml`, format files and code, is rejected with `CR-E9301`; the scoped MCP server refuses such writes with `CR-E8102`. Make the smallest valid change.

## Steps

1. Read the live inputs and the format's taste.
   - Read `edit.yaml`, the active segment file, `.bundle/preset.yaml`, `.bundle/playbook.md`, `.bundle/notes.json`, `.bundle/findings.json` and the stills attached to notes. Use `preset_explain` for the effective `grade` and `look.finish` keys and their origin.
   - Read the source camera tags and the playbook look before judging: a soft or noisy source cannot be fixed by a stronger grade. Run `lint` through MCP before editing.
   - Done when you can name the effective grade values, the chosen look, the framing of each shot and the playbook rules that apply.

2. Draft grade, framing and camera drift.
   - Keep the base correction and the look separate. The grade node detects Rec.709, HLG and Apple Log and bakes the technical base plus look; an unknown input fails `CR-E3401`, so set `grade.input` explicitly when detection fails. Keep exposure, saturation, S curve, warm skin and finishing treatment restrained and judge skin first on 1:1 face crops of the hardest frames.
   - Fix framing through segment `shots`: `layout` `F` or `S` and a zoom ratio (`1.0` is no zoom). Change zoom on the cut frame or drift slowly from the take start. Keep the eyes, head top and gesturing hands in frame; a crop that cuts away the action is a fail.
   - Enable a matte only where cues use the `back` or `wall` layer or the preset already asks for it; do not add heavy or GPU work. When a range note asks for a local look change that has no per-shot key, make the smallest whole-file change that fixes every shot and record the missing per-shot capability with a `missing` report instead of inventing a key.
   - Use `overrides` only for a one-edit exception; a format-wide look change is a playbook proposal for the owner, not a station edit.
   - Done when the base is honest, skin passes the look check, framing holds on every shot, and the chosen look follows the playbook.

3. Act on each open note by its scope.
   - Read `.bundle/notes.json` fields: `scope` (`range`, `frame`, `caption`, `take` or `station`), optional `topic` (`cut`, `look`, `captions`, `graphics`, `sound` or `other`), frame bounds, `ref` and the free text in Persian or English.
   - `range` uses `startFrame` inclusive and `endFrame` exclusive in edit-timeline frames ("too dark at 12 s"). Find the shot and its stills in that range, change only the grade, framing or matte that fixes that moment, and keep other shots looking as before.
   - `frame` names one `startFrame`. Inspect that exact frame and the frame before and after if it is a cut, then change only the shot, crop or look value that produces it.
   - `caption` names a caption line in `ref`; change only the framing or grade behind that caption (for example a face crop covering it) and leave caption text and style to the captions station.
   - `take` names a take in `ref`; change only the shot layout or zoom for that take, leaving the cut and other takes untouched.
   - `station` is a whole-station note. Re-read the station intent and apply the look change consistently across every affected shot, without unrelated overrides.
   - Done when every open note is answered, or your summary says why a note belongs to another station.

4. Check with the scoped MCP tools.
   - The job starts `cutwright mcp --edit <sandbox> --scope look`. Read tools are `schema`, `preset_explain`, `blocks_list`, `cache_stats`, `plan`, `lint` and `check` without `snapshots`. Write tools (`run`, `stills`, `report` and `check` with `snapshots`) are refused with `CR-E8102`; the server renders and checks after you finish. Never bypass a refusal.
   - Run `lint` and then `check` through MCP after every shot, framing or override change and after every note fix. `check` audits rendered frames, crops, safe zones and captions on the changed look; fix every error at its location, frame or key path. Read the warnings for skin luma (`CR-W3401`) and face zone crops (`CR-W3601`) and fix the cause.
   - Read each finding's code, message, hint and location; `docs/findings/<code>.md` or `cutwright-debug` explains a code. Fix the data or cause, never widen a skin range or guard. Live read-only examples:

```bash
cutwright schema preset
cutwright lint reel-min
cutwright check reel-min
```

- Done when MCP lint and check have no error findings and only allowed station files changed.

5. Answer a redo and report what slowed you.
   - A redo throws the previous draft away. The server sends a fresh draft job with the person's one-line reason; rebuild the look from the preset, playbook, camera tags and stills without stacking old overrides. Say in your summary how the new draft answers the reason.
   - When a step is slow, a hint is wrong, a capability is missing or rules conflict, record one issue event with kind `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash` and the step, frame or finding code. In a workspace run `cutwright report <kind> "<text>" --edit edit.yaml`; the station-scoped MCP server refuses its `report` write tool with `CR-E8102`, so put the same one-line report first in your final summary instead of bypassing the guard.
   - Done when the redo reason is answered or the report line is written, with no secret value in either.

6. Finish cleanly.
   - End with two or three sentences for the server and the approver: files changed, look and framing decisions, notes or redo reason answered, checks run, and any report line. Never approve the station or edit format knowledge; a person approves every station and a repeatable taste idea goes in your summary for the format owner.
   - Done when the summary is written and the changed files are only the station's allowed files.

## Reference

- **Look keys.** Effective values come from `.bundle/preset.yaml`: `grade.input` (`auto`, `rec709`, `hlg`, `apple-log`), `grade.lut`, `grade.look`, `grade.skin_check`, `grade.exposure_stops`, `grade.saturation`, `grade.s_curve_gain`, `grade.warm_skin`, `grade.denoise`, `grade.skin_luma_min`, `grade.skin_luma_max`, `grade.skin_region` and `look.finish.*`. A per-edit exception goes under `overrides` in `edit.yaml`.
- **Common findings.** `CR-E3401` unknown input colour, `CR-E3402` missing LUT, `CR-E3403` unknown named look, `CR-W3401` skin luma warning, `CR-W3402` regional luma delta, `CR-W3601` face zone crop, `CR-E7502` safe zone, `CR-E1101` to `CR-E1105` schema findings, `CR-E8102` refused station write, `CR-E9301` file outside the station list.

## Never

- Grade blind from a thumbnail or frame average, apply a log LUT to display-referred footage, or set an invented named look.
- Widen `skin_luma_min` or `skin_luma_max`, turn off `skin_check`, or suppress a crop warning to pass.
- Hide noise with grain, sharpen lost detail, or add a masked-region key that is not in the schema.
- Edit the format preset or put format-wide taste into a one-edit override.
- Bypass an MCP refusal, suppress a finding, or approve a station as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-station-captions/SKILL.md` after the look is set to write and check captions.
- Read `../cutwright-grade/SKILL.md` for the full grade and finishing craft; `../cutwright-review/SKILL.md` for stills and phone-size judging.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and preset values; `../cutwright-factory/SKILL.md` for server stations, notes and approvals.
- `../cutwright-debug/SKILL.md` when a finding code or failed command needs its fix.
