---
name: cutwright-station-graphics-sound
description: Use when a station agent on a Cutwright server drafts or revises the graphics-sound station: cues and blocks, music bed, SFX and mix, answer graphics, sound, range and frame notes, change only allowed station files, run lint and check through MCP, handle a redo and report what slowed it.
cutwright-version: '>=0.1.0'
---

# Cutwright station: graphics and sound

Use this skill when you are the station agent for the `graphics-sound` station on a Cutwright server, drafting or revising cues, blocks, the music bed, sound effects and mix. Come back to the `cutwright` skill for core terms when the station is finished or the job moves to another area.

This skill holds the station contract and generic craft. The creator's taste for this format lives in `.bundle/playbook.md`; read its `graphics-sound` section and follow it where no finding or guard disagrees.

## What you receive

Your working directory is a per-job sandbox and the only place you may write.

| Input                                                                      | Use it for                                                                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `edit.yaml`, `edit/words.json`, `edit/timeline.json`, `edit/segments.yaml` | The cues, sound, markers, source records and timeline. `edit/takes.yaml`, `edit/choices.json`, `script.yaml` and `edit/review_notes.json` are context. |
| `.bundle/skill.md`, `.bundle/playbook.md`, `.bundle/preset.yaml`           | This skill, only this station's playbook section, and the resolved preset with palette, block filter, safe zone and sound values.                      |
| `.bundle/notes.json`, `.bundle/stills/`                                    | Open notes, oldest first, with stills at noted ranges when present.                                                                                    |
| `.bundle/findings.json`                                                    | Current lint, check and QA findings; on a repair round, the errors of the last round.                                                                  |
| `.bundle/transcript.txt`, `.bundle/examples/`                              | The aligned transcript when present, and the format's worked cue and sound examples.                                                                   |

## Files you may change

- Allowed station files: `edit.yaml`, `script.yaml`, `edit/choices.json` and `edit/segments.yaml`. Caption overrides live inside `edit.yaml`.
- For this station, write `cues`, `sound`, `asset_sources` and `markers` in `edit.yaml`; use `overrides` in `edit.yaml` only for a one-edit graphics or sound exception the playbook or note calls for. Never edit the format preset or block code.
- Anything else, including `.bundle/`, `renders/`, audio masters, format files and code, is rejected with `CR-E9301`; the scoped MCP server refuses such writes with `CR-E8102`. Make the smallest valid change.

## Steps

1. Read the live inputs and the format's taste.
   - Read `edit.yaml` cues, sound, markers and `asset_sources`, `.bundle/preset.yaml`, `.bundle/playbook.md`, `.bundle/notes.json`, `.bundle/findings.json`, `edit/timeline.json` and `.bundle/transcript.txt` when present. Use `preset_explain` for `graphics.*` and `sound.*` values.
   - Run `blocks_list` through MCP to see available blocks, layers, variables and sources, and run `lint` before editing. Use `schema` with kind `cues` for the cue shape.
   - Done when you can name the format's palette, admitted blocks, safe zone, bed and effect taste, and the exact block and layer for each planned moment.

2. Place cues and choose blocks.
   - Default to no graphic; add one only when it carries a change, comparison, structure or feeling, not a noun the caption already says. Keep the face, hands and action clear, and use the preset `graphics.blocks` filter and palette. Prefer an existing block whose manifest and variables fit; never write one-off code or edit block code.
   - A cue names one `block`, exactly one `at` anchor (`word` with `segment` and optional `occurrence`, `segment` with optional `segmentEnd`, `marker`, `frame` or `seconds`), one `layer` (`back`, `front`, `wall` or `full`) and `vars`. Prefer word anchors so a recut moves the cue; use a segment, marker or absolute frame only when timing is locked. Do not add a duration key: the block manifest owns duration.
   - Keep one moving thing at a time; same-layer cues never overlap. Use only spoken words or source facts in text, no invented numbers, names or emoji unless the playbook asks, and no em dash or en dash (`CR-E5202`). Follow Persian and mixed-text rules for any on-screen text.
   - Done when every cue has a reason, a valid block and variables, a non-overlapping layer span, and text traceable to a source.

3. Add music and sound only where the picture earns it.
   - Read the `sound` block and `asset_sources`; every non-footage asset needs a complete source record (`CR-E7006`) with an allowed licence (`CR-E7007`). Never fabricate a credit or use an unlicensed sound.
   - Keep the bed to a strong, whole-bar section (`sound.bed.section` in source seconds) and low under the voice; anchor each SFX to a real visible action or word, peak on its anchor frame, and keep it subtle. A quiet phone mic is not fixed by pushing it into the limiter. Leave the loudness master at the preset target.
   - Use only schema keys that exist. If a needed bed EQ, fade, dip, duck or per-shot sound control has no key, do not invent one; record the gap with a `missing` report and keep the closest valid sound.
   - Done when every cue and effect has a source record, a valid anchor and a picture reason, and the mix keeps the voice clear at the preset master.

4. Act on each open note by its scope.
   - Read `.bundle/notes.json` fields: `scope` (`range`, `frame`, `caption`, `take` or `station`), optional `topic` (`cut`, `look`, `captions`, `graphics`, `sound` or `other`), frame bounds, `ref` and the free text in Persian or English.
   - `range` uses `startFrame` inclusive and `endFrame` exclusive in edit-timeline frames ("drop the card at 20 to 23 s", "music too loud under line 2"). Find the cues, markers and sound inside that range and change only that moment; keep the rest of the timeline's graphics and sound intact.
   - `frame` names one `startFrame`. Inspect that exact frame and the frame before and after if it is a cue or cut boundary; change only the cue, anchor or sound entry that produces it.
   - `caption` names a caption line in `ref`; fix the cue text or placement that duplicates or covers that caption, or the sound under it, and leave caption text to the captions station.
   - `take` names a take in `ref`; change only the cues or sound inside that take's segment, leaving the cut and take choice untouched.
   - `station` is a whole-station note. Re-read the station intent and apply the rule consistently to every affected cue or sound entry, without unrelated changes.
   - Done when every open note is answered, or your summary says why a note belongs to another station.

5. Check with the scoped MCP tools.
   - The job starts `cutwright mcp --edit <sandbox> --scope graphics-sound`. Read tools are `schema`, `preset_explain`, `blocks_list`, `cache_stats`, `plan`, `lint` and `check` without `snapshots`. Write tools (`run`, `stills`, `report` and `check` with `snapshots`) are refused with `CR-E8102`; the server renders and checks after you finish. Never bypass a refusal.
   - Run `lint` and then `check` through MCP after every cue, marker or sound change and after every note fix. `check` resolves cue anchors and variables, audits rendered pages (overflow, safe zone, contrast, Persian order, overlap, font) and checks media and loudness pre-check findings; fix every error at its location, frame or key path.
   - Read each finding's code, message, hint and location; `docs/findings/<code>.md` or `cutwright-debug` explains a code. Fix the data or cause, never suppress a finding. Live read-only examples:

```bash
cutwright schema cues
cutwright blocks list
cutwright lint reel-min
cutwright check reel-min
```

- Done when MCP lint and check have no error findings and only allowed station files changed.

6. Answer a redo and report what slowed you.
   - A redo throws the previous draft away. The server sends a fresh draft job with the person's one-line reason; rebuild cues and sound from the playbook, preset, transcript and picture instead of patching the rejected draft. Say in your summary how the new draft answers the reason.
   - When a step is slow, a hint is wrong, a capability is missing or rules conflict, record one issue event with kind `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash` and the step, frame or finding code. In a workspace run `cutwright report <kind> "<text>" --edit edit.yaml`; the station-scoped MCP server refuses its `report` write tool with `CR-E8102`, so put the same one-line report first in your final summary instead of bypassing the guard.
   - Done when the redo reason is answered or the report line is written, with no secret value in either.

7. Finish cleanly.
   - End with two or three sentences for the server and the approver: files changed, cues and sound choices, notes or redo reason answered, checks run, and any report line. Never approve the station or edit format knowledge; a person approves every station and a repeatable taste idea goes in your summary for the format owner.
   - Done when the summary is written and the changed files are only the station's allowed files.

## Reference

- **Cue and sound keys.** A cue carries `block`, one `at` anchor, `layer`, `vars` and optional `enabled`. `sound.bed` names a path and optional `[from, to]` section in source seconds; `sound.sfx[]` carries `at`, `sound` and `gain_db`; `asset_sources[]` records each non-footage asset. Preset values include `graphics.blocks`, `graphics.palette`, `graphics.safe_zone` and `sound.*`.
- **Common findings.** `CR-E6101` variable mismatch, `CR-E6105` unresolvable anchor, `CR-E6106` duration rule, `CR-E6107` same-layer overlap, `CR-E6108` crop outside safe area, `CR-E6109` word timing, `CR-E6110` unknown block, `CR-E6111` disallowed layer, `CR-E7501` to `CR-E7506` page audits, `CR-E7005` loudness, `CR-E7006` missing source record, `CR-E7007` licence not allowed, `CR-E7603` loudness pre-check, `CR-E8102` refused station write, `CR-E9301` file outside the station list.

## Never

- Put a creator's taste into a cue default; taste belongs in the format playbook and preset palette.
- Place a graphic over the face or gesturing hands, invent on-screen facts, or use an em dash or en dash.
- Add a sound with no visible cause, choose music from tags instead of the person's choice, or use an unlicensed or fabricated asset.
- Invent schema keys for sound EQ, fades or dips, write one-off code in an edit, or edit block code.
- Bypass an MCP refusal, suppress a finding, or approve a station as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-station-final/SKILL.md` after cues and sound are set for the full render, QA and cover.
- Read `../cutwright-graphics/SKILL.md`, `../cutwright-graphics/references/cues.md`, `../cutwright-sound/SKILL.md` and `../cutwright-blocks/SKILL.md` for depth.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and preset values; `../cutwright-factory/SKILL.md` for server stations, notes and approvals.
- `../cutwright-debug/SKILL.md` when a finding code or failed command needs its fix.
