---
name: cutwright-station-captions
description: Use when a station agent on a Cutwright server drafts or revises the captions station: caption groups, text, highlights and style from spoken words, answer range, frame or caption notes, change only allowed station files, run lint and check through MCP, handle a redo and report what slowed it.
cutwright-version: '>=0.1.0'
---

# Cutwright station: captions

Use this skill when you are the station agent for the `captions` station on a Cutwright server, drafting or revising caption groups, text, highlights and style. Come back to the `cutwright` skill for core terms when the station is finished or the job moves to another area.

This skill holds the station contract and generic craft. The creator's taste for this format lives in `.bundle/playbook.md`; read its `captions` section and follow it where no finding or guard disagrees.

## What you receive

Your working directory is a per-job sandbox and the only place you may write.

| Input                                                                      | Use it for                                                                                                                                         |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit.yaml`, `edit/words.json`, `edit/timeline.json`, `edit/segments.yaml` | The caption overrides, aligned words and timeline. `edit/takes.yaml`, `edit/choices.json`, `script.yaml` and `edit/review_notes.json` are context. |
| `.bundle/skill.md`, `.bundle/playbook.md`, `.bundle/preset.yaml`           | This skill, only this station's playbook section, and the resolved preset with caption engine, style, font, positions and highlights.              |
| `.bundle/notes.json`, `.bundle/stills/`                                    | Open notes, oldest first, with stills at noted ranges when present.                                                                                |
| `.bundle/findings.json`                                                    | Current lint, check and QA findings; on a repair round, the errors of the last round.                                                              |
| `.bundle/transcript.txt`, `.bundle/examples/`                              | The aligned transcript when present, and the format's worked caption examples.                                                                     |

## Files you may change

- Allowed station files: `edit.yaml`, `script.yaml`, `edit/choices.json` and `edit/segments.yaml`. Caption overrides live inside `edit.yaml`.
- For this station, write `captions.overrides.<segmentId>` in `edit.yaml` as an ordered list of `[wordCount, text]` or `[wordCount, text, {highlight: {phrase: swatch}}]` groups. Use `overrides.captions` in `edit.yaml` only for a one-edit style exception the playbook or note calls for; never edit the format preset.
- Anything else, including `.bundle/`, `renders/`, `edit/takes.yaml`, caption output files, format files and code, is rejected with `CR-E9301`; the scoped MCP server refuses such writes with `CR-E8102`. Make the smallest valid change.

## Steps

1. Read the live inputs and the format's taste.
   - Read `edit.yaml` captions and overrides, `.bundle/preset.yaml` caption values, `.bundle/playbook.md`, `.bundle/notes.json`, `.bundle/findings.json`, `edit/words.json` and `.bundle/transcript.txt` when present. Use `preset_explain` for effective `captions.*` and `language.digits` values.
   - Run `lint` through MCP before editing. Use `schema` with kind `edit` when a key is unclear.
   - Done when you can name the caption engine, style, word range, position, highlight swatches, digit style and playbook rules for this edit.

2. Write caption groups that say what was spoken.
   - Captions are what the speaker actually said, timed to the aligned words, never the written script. Use only spoken words; if a word was cut out it is not captioned, and before and after a rebuild the word counts must match. Never add a fact, number, price, city, name or artifact the speaker did not say.
   - Keep automatic grouping inside the preset `captions.words` range and inside one segment; a group never crosses a cut. Use overrides for multi-word terms, highlighted phrases and corrections; their `wordCount` values must add up to the segment's aligned word count and each group needs at least one word, or the captions node raises `CR-E5301`.
   - Write override text verbatim as it should appear: Persian letters, ZWNJ, preset digits and Latin terms kept as Latin. Never put a thousands separator inside a Persian number (`CR-E5201`) and never use an em dash or en dash (`CR-E5202`). A highlight phrase must occur in its group text and follow the playbook's highlight rules; keep a Latin run whole and colour spans inside it (`CR-W5203` warns on a split run).
   - Keep the style, font, position and highlight swatches from the playbook and preset. Change style only through a justified one-edit override; a format-wide style change is a playbook proposal for the owner.
   - Done when every caption traces to spoken words, every group stays inside its segment and word range, overrides have valid word counts and highlights, and Persian and mixed text follow the rules.

3. Act on each open note by its scope.
   - Read `.bundle/notes.json` fields: `scope` (`range`, `frame`, `caption`, `take` or `station`), optional `topic` (`cut`, `look`, `captions`, `graphics`, `sound` or `other`), frame bounds, `ref` and the free text in Persian or English.
   - `caption` names a caption line id in `ref`. Find that group in the segment's override or aligned words and fix only that line's text, word split or highlight, keeping the segment word count whole.
   - `range` uses `startFrame` inclusive and `endFrame` exclusive in edit-timeline frames. Find every caption group whose span overlaps the range and change only those groups; keep the rest of the edit's captions untouched.
   - `frame` names one `startFrame`. Find the caption group covering that frame and inspect the frame before and after if it is a cut; fix the timing, text or opacity that produces that moment.
   - `take` names a take in `ref`; change only the caption groups inside that take's segment and leave the take choice itself to the takes station.
   - `station` is a whole-station note. Re-read the station intent and apply the caption rule consistently across every affected group, without unrelated text changes.
   - Done when every open note is answered, or your summary says why a note belongs to another station.

4. Check with the scoped MCP tools.
   - The job starts `cutwright mcp --edit <sandbox> --scope captions`. Read tools are `schema`, `preset_explain`, `blocks_list`, `cache_stats`, `plan`, `lint` and `check` without `snapshots`. Write tools (`run`, `stills`, `report` and `check` with `snapshots`) are refused with `CR-E8102`; the server renders and checks after you finish. Never bypass a refusal.
   - Run `lint` and then `check` through MCP after every caption override change and after every note fix. `lint` catches text rules; `check` audits rendered caption pages, overflow, safe zones, contrast, Persian run order and overlap (`CR-E7501` to `CR-E7506`). The captions node raises `CR-E5301` for count or highlight errors, so verify word counts against the aligned transcript in the same pass.
   - Read each finding's code, message, hint and location; `docs/findings/<code>.md` or `cutwright-debug` explains a code. Fix the data or cause, never suppress a finding. Live read-only examples:

```bash
cutwright schema edit
cutwright lint reel-min
cutwright check reel-min
```

- Done when MCP lint and check have no error findings, every override count matches the aligned words, and only allowed station files changed.

5. Answer a redo and report what slowed you.
   - A redo throws the previous draft away. The server sends a fresh draft job with the person's one-line reason; rebuild captions from the aligned transcript, preset and playbook rather than patching the rejected overrides. Say in your summary how the new draft answers the reason.
   - When a step is slow, a hint is wrong, a capability is missing or rules conflict, record one issue event with kind `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash` and the step, frame or finding code. In a workspace run `cutwright report <kind> "<text>" --edit edit.yaml`; the station-scoped MCP server refuses its `report` write tool with `CR-E8102`, so put the same one-line report first in your final summary instead of bypassing the guard.
   - Done when the redo reason is answered or the report line is written, with no secret value in either.

6. Finish cleanly.
   - End with two or three sentences for the server and the approver: files changed, notes or redo reason answered, checks run, and any report line. Never approve the station or edit format knowledge; a person approves every station and a repeatable taste idea goes in your summary for the format owner.
   - Done when the summary is written and the changed files are only the station's allowed files.

## Reference

- **Caption keys.** `captions.overrides.<segmentId>` lists `[wordCount, text]` or `[wordCount, text, {highlight: {phrase: swatch}}]`; `overrides.captions` holds a one-edit exception. Preset values include `captions.engine`, `style`, `font`, `weight`, `words`, `position` and `highlights`, and `language.digits`.
- **Common findings.** `CR-E5201` Persian thousands separator, `CR-E5202` em or en dash, `CR-W5203` highlight splits a Latin run, `CR-E5301` caption group word count or missing highlight, `CR-E7501` text overflow, `CR-E7502` safe zone, `CR-E7503` low contrast, `CR-E7504` Persian run order, `CR-E7505` caption overlap, `CR-E7506` missing font, `CR-E8102` refused station write, `CR-E9301` file outside the station list.

## Never

- Invent on-screen text, facts, numbers, names or artifacts the speaker did not say and no source supports.
- Put an em dash or en dash in caption or on-screen text, or a thousands separator inside a Persian number.
- Split a Latin run into separate elements or let a highlight break its order.
- Edit the format preset, rendered caption files, ASS output or `captions.json` by hand; fix the spec or a justified one-edit override.
- Bypass an MCP refusal, suppress a finding, or approve a station as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-station-graphics-sound/SKILL.md` for cues, blocks and the sound mix around the captions.
- Read `../cutwright-captions/SKILL.md` and `../cutwright-captions/references/persian.md` for the full caption and Persian rules.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and preset values; `../cutwright-factory/SKILL.md` for server stations, notes and approvals.
- `../cutwright-debug/SKILL.md` when a finding code or failed command needs its fix.
