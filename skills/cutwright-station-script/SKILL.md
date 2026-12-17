---
name: cutwright-station-script
description: Use when a station agent on a Cutwright server drafts or revises the script station: clean spoken lines and the read sheet from the brief and transcript, answer station notes, change only allowed station files, run lint and check through MCP, handle a redo and report what slowed it.
cutwright-version: '>=0.1.0'
---

# Cutwright station: script

Use this skill when you are the station agent for the `script` station on a Cutwright server, drafting or revising clean lines, the read sheet and the transcript alignment. Come back to the `cutwright` skill for core terms when the station is finished or the job moves to another area.

This skill holds the station contract and generic craft. The creator's taste for this format lives in `.bundle/playbook.md`; read its `script` section and follow it where no finding or guard disagrees.

## What you receive

Your working directory is a per-job sandbox and the only place you may write.

| Input                                                            | Use it for                                                                                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit.yaml`, `script.yaml` and the copied `edit/*` files         | The current edit and script; `edit/takes.yaml`, `edit/words.json`, `edit/timeline.json` and `edit/review_notes.json` are read-only context. |
| `.bundle/skill.md`, `.bundle/playbook.md`, `.bundle/preset.yaml` | This skill, only this station's playbook section, and the resolved preset.                                                                  |
| `.bundle/notes.json`, `.bundle/stills/`                          | Open notes, oldest first, with the stills at their ranges when any exist.                                                                   |
| `.bundle/findings.json`                                          | Current lint, check and QA findings; on a repair round, the errors of the last round.                                                       |
| `.bundle/transcript.txt`, `.bundle/examples/`                    | The aligned transcript when the edit has one, and the format's worked examples.                                                             |

## Files you may change

- Allowed station files: `edit.yaml`, `script.yaml`, `edit/choices.json` and `edit/segments.yaml`. Caption overrides live inside `edit.yaml`.
- For this station, edit `script.yaml` first. Touch `edit.yaml` only for the `script:` reference, title or a value that belongs to the script station, and touch choices or segments only when a note explicitly asks for that dependency.
- Anything else, including `.bundle/`, `renders/`, `edit/takes.yaml`, format files and code, is rejected with `CR-E9301`; the scoped MCP server refuses such writes with `CR-E8102`. Make the smallest valid change.

## Steps

1. Read the live inputs and the format's taste.
   - Read `edit.yaml`, `script.yaml`, `.bundle/playbook.md`, `.bundle/preset.yaml`, `.bundle/notes.json`, `.bundle/findings.json` and `.bundle/transcript.txt` when present. Open `.bundle/stills/` only for stills attached to notes.
   - Run `lint` through MCP before editing to see the current static findings. Use `schema` with kind `edit` or `cues` when a key is unclear.
   - Done when you can name the script lines to add, shorten, split or mark optional and the playbook rules that apply.

2. Draft clean spoken lines for the read sheet.
   - Write `script.yaml` as a non-empty list of plain lines or objects `{id, text, optional, parts}`. Keep every id stable: takes, choices, segments and notes address lines by id. Add `optional: true` for a line that may be left out or was not shot, and use `parts` only for a line that splits into separately pickable parts.
   - Keep every line short enough to say in one breath, one idea per line, in the person's register. Use only facts, names and numbers from the brief, sources or transcript; never invent a claim. Follow Persian typography and never use an em dash or en dash in spoken text.
   - After intake, compare the transcript with each line. Fix what the note asks at its line id; report a real mismatch without rewriting words that affect takes unless the note asks. The read sheet is rendered from `script.yaml`, so keep the text readable at a glance.
   - Done when every line matches the schema, ids stay unique, and the script follows the brief, transcript and playbook.

3. Act on each open note by its scope.
   - Read `.bundle/notes.json` fields: `scope` (`range`, `frame`, `caption`, `take` or `station`), optional `topic` (`cut`, `look`, `captions`, `graphics`, `sound` or `other`), frame bounds, `ref` and the free text in Persian or English.
   - `range` uses `startFrame` inclusive and `endFrame` exclusive in edit-timeline frames. For a script station, map the range to the lines whose segments cover it and change only those lines unless the ripple reaches another line.
   - `frame` names one `startFrame`. Map it to the line and word at that frame and change only what produces that moment; check the frame before and after when it is a boundary.
   - `caption` names a caption line in `ref`. Change the script line only if the note says the spoken line is wrong; caption overrides belong to the captions station, so leave `captions.overrides` alone unless the note names the script text that drives them.
   - `take` names a take in `ref`. Change the script line behind that take only when the note points at the words; take choices belong to the takes station.
   - `station` is a whole-station note. Re-read the full script intent and apply the change consistently across every matching line, without unrelated rewrites.
   - Done when every open note is answered, or your summary says why a note belongs to another station.

4. Check with the scoped MCP tools.
   - The job starts `cutwright mcp --edit <sandbox> --scope script`. Read tools are `schema`, `preset_explain`, `blocks_list`, `cache_stats`, `plan`, `lint` and `check` without `snapshots`. Write tools (`run`, `stills`, `report` and `check` with `snapshots`) are refused with `CR-E8102`; the server renders and checks after you finish. Never bypass a refusal.
   - Run `lint` after every draft and every note fix. Fix every error at its file, line and key path; fix warnings when they affect spoken text or style. Run `check` through MCP when you also changed `edit.yaml` cues or captions, or when `.bundle/findings.json` holds check codes; otherwise lint is the script station's gate.
   - Read each finding's code, message, hint and location; `docs/findings/<code>.md` or `cutwright-debug` explains a code. Fix the data or cause, never the guard. Live read-only examples:

```bash
cutwright schema edit
cutwright lint reel-min
```

- Done when MCP lint has no error findings, check is clean when it applies, and only allowed station files changed.

5. Answer a redo and report what slowed you.
   - A redo throws the previous draft away. The server sends a fresh draft job with the person's one-line reason; treat the copied files as input state and rebuild the script from the reason, brief, transcript and playbook. Do not keep changes the reason rejects, and say in your summary how the new draft answers the reason.
   - When a step is slow, a hint is wrong, a capability is missing or rules conflict, record one issue event with kind `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash` and the step, frame or finding code. In a workspace run `cutwright report <kind> "<text>" --edit edit.yaml`; the station-scoped MCP server refuses its `report` write tool with `CR-E8102`, so put the same one-line report first in your final summary instead of bypassing the guard.
   - Done when the redo reason is answered or the report line is written, with no secret value in either.

6. Finish cleanly.
   - End with two or three sentences for the server and the approver: files changed, notes or redo reason answered, checks run, and any report line. Never approve the station or edit format knowledge; a person approves every station and a repeatable taste idea goes in your summary for the format owner.
   - Done when the summary is written and the changed files are only the station's allowed files.

## Reference

- **Script shape.** `script.yaml` is a non-empty list of plain strings or `{id, text, optional, parts}` objects; merged ids such as `3+4` are input-only and expand to picker ids such as `3plus4`. The read sheet, take matching and choices all address the expanded ids.
- **Common findings.** `CR-E1101` unknown key, `CR-E1102` wrong type, `CR-E1103` missing required value, `CR-E1104` invalid value, `CR-E1105` invalid YAML, `CR-E5201` Persian thousands separator, `CR-E5202` em or en dash, `CR-E8102` refused station write, `CR-E9301` file outside the station list.

## Never

- Invent facts, names, numbers or claims the speaker or source does not support.
- Rename a script line id, an expanded part id or a kept line that takes and choices reference.
- Put an em dash or en dash in spoken or on-screen text; keep Persian orthography, digits and ZWNJ correct.
- Edit `.bundle/`, `renders/`, `edit/takes.yaml`, format files, presets or code; change only allowed station files.
- Bypass an MCP refusal, suppress a finding, or approve a station as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-station-takes/SKILL.md` when takes matching and take choices follow the script.
- Read `../cutwright-edit-story/SKILL.md` for a story script and `../cutwright-spec/SKILL.md` for `edit.yaml` keys.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and preset values; `../cutwright-factory/SKILL.md` for server stations, notes and approvals.
- `../cutwright-debug/SKILL.md` when a finding code or failed command needs its fix.
