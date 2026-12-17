---
name: cutwright-station-rough-cut
description: Use when a station agent on a Cutwright server drafts or revises the rough-cut station: segments, gaps, shots, layout and zoom on measured edges, answer cut notes, change only allowed station files, run lint and check through MCP, handle a redo and report what slowed it.
cutwright-version: '>=0.1.0'
---

# Cutwright station: rough cut

Use this skill when you are the station agent for the `rough-cut` station on a Cutwright server, drafting or revising segments, gaps and shots. Come back to the `cutwright` skill for core terms when the station is finished or the job moves to another area.

This skill holds the station contract and generic craft. The creator's taste for this format lives in `.bundle/playbook.md`; read its `rough-cut` section and follow it where no finding or guard disagrees.

## What you receive

Your working directory is a per-job sandbox and the only place you may write.

| Input                                                                 | Use it for                                                                                                                                                      |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit.yaml`, `script.yaml`, `edit/choices.json`, `edit/segments.yaml` | The current edit, picked takes and segment list. `edit/words.json`, `edit/timeline.json`, `edit/takes.yaml` and `edit/review_notes.json` are read-only context. |
| `.bundle/skill.md`, `.bundle/playbook.md`, `.bundle/preset.yaml`      | This skill, only this station's playbook section, and the resolved preset.                                                                                      |
| `.bundle/notes.json`, `.bundle/stills/`                               | Open notes, oldest first, with the stills at their ranges when any exist.                                                                                       |
| `.bundle/findings.json`                                               | Current lint, check and QA findings; on a repair round, the errors of the last round.                                                                           |
| `.bundle/transcript.txt`, `.bundle/examples/`                         | The aligned transcript when the edit has one, and the format's worked examples.                                                                                 |

## Files you may change

- Allowed station files: `edit.yaml`, `script.yaml`, `edit/choices.json` and `edit/segments.yaml`. Caption overrides live inside `edit.yaml`.
- For this station, write segments in `edit.yaml` when they are inline, or in `edit/segments.yaml` when `edit.yaml` names that file as `segments:`. Never keep two copies of the segment list. Write shots inside their segments, markers in `edit.yaml`, and `chapters` in `edit.yaml` for `kind: youtube`.
- Anything else, including `.bundle/`, `renders/`, `edit/takes.yaml`, `edit/words.json`, format files and code, is rejected with `CR-E9301`; the scoped MCP server refuses such writes with `CR-E8102`. Make the smallest valid change.

## Steps

1. Read the live inputs and the format's taste.
   - Read `edit.yaml`, the active segment file, `script.yaml`, `edit/choices.json`, `edit/words.json`, `edit/timeline.json`, `.bundle/playbook.md`, `.bundle/preset.yaml`, `.bundle/notes.json`, `.bundle/findings.json` and `.bundle/transcript.txt` when present.
   - Run `lint` through MCP before editing. Use `schema` with kind `edit` when a key is unclear and `preset_explain` for layout or cut handle values.
   - Done when you can name the segments, shots, gaps and playbook timing rules for the draft.

2. Draft segments, gaps and shots.
   - Write every time in source seconds at this edge: segment `in`, `out`, `skip_before_s`, `skip_after_s`, `expect` bounds, shot `at` and marker `at`. The compiler converts to integer frames once. Keep segment ids stable because captions, cues and notes refer to them.
   - Every cut needs a reason: a new idea, a move, an answer or a payoff. Remove dead air and false starts; cut edges sit in measured silence, never on a transcript word midpoint alone. Set `expect: {in, out}` only for a settled edge, and update it when a note moves that edge so the run does not stop on `CR-E3201`.
   - Keep hard cuts only. Use the preset layouts `F` and `S` and up to three zoom levels, changing zoom on the cut frame or drifting slowly from take start. Never meet two takes at the same zoom and layout; always change zoom on a jump cut inside a line.
   - For `kind: youtube`, add `chapters` in `edit.yaml` only: a non-empty list starting at `0` in output-timeline seconds, strictly increasing, at topic changes. For a story, keep its simpler arc and the playbook's order.
   - When a cut or segment length changes, the timeline ripples later. Word, segment and marker anchors follow; absolute `frame` and `seconds` cue or sound anchors do not, so check them and report any shift in your summary.
   - Done when every segment has a source span, shots and a reason, no cut sits on a clipped word or dead air, and the timeline matches the playbook.

3. Act on each open note by its scope.
   - Read `.bundle/notes.json` fields: `scope` (`range`, `frame`, `caption`, `take` or `station`), optional `topic` (`cut`, `look`, `captions`, `graphics`, `sound` or `other`), frame bounds, `ref` and the free text in Persian or English.
   - `range` uses `startFrame` inclusive and `endFrame` exclusive in edit-timeline frames and usually carries topic `cut` ("4 to 8 s drags, tighten"). Find every segment and shot inside that range and tighten or recut only that moment; later ripple is allowed and should be named in your summary.
   - `frame` names one `startFrame`, for example a cut point or shot change. Inspect the frame before and after, then move only that cut, shot or marker to the exact frame.
   - `caption` names a caption line in `ref`; change the segment timing only when the caption is clipped or out of sync, and leave caption text to the captions station.
   - `take` names a take in `ref`; change the segment source span or layout for that take only, leaving other lines' choices alone.
   - `station` is a whole-station note. Re-read the station intent and apply the cut or pacing rule consistently across the affected segments, without unrelated rewrites.
   - Done when every open note is answered, or your summary says why a note belongs to another station.

4. Check with the scoped MCP tools.
   - The job starts `cutwright mcp --edit <sandbox> --scope rough-cut`. Read tools are `schema`, `preset_explain`, `blocks_list`, `cache_stats`, `plan`, `lint` and `check` without `snapshots`. Write tools (`run`, `stills`, `report` and `check` with `snapshots`) are refused with `CR-E8102`; the server renders and checks after you finish. Never bypass a refusal.
   - Run `lint` and then `check` through MCP after every segment or shot change and after every note fix. `check` resolves caption and cue timing on the new timeline, audits rendered pages and catches cut, crop and overlap findings; fix every error at its location, frame or key path. Do not wait for the server to find a broken reference.
   - Read each finding's code, message, hint and location; `docs/findings/<code>.md` or `cutwright-debug` explains a code. Fix the data or cause, never the guard. Live read-only examples:

```bash
cutwright schema edit
cutwright lint reel-min
cutwright check reel-min
```

- Done when MCP lint and check have no error findings and only allowed station files changed.

5. Answer a redo and report what slowed you.
   - A redo throws the previous draft away. The server sends a fresh draft job with the person's one-line reason; rebuild the cut from the transcript, picked takes, measured edges and playbook. Do not keep cuts the reason rejects, and say in your summary how the new draft answers the reason.
   - When a step is slow, a hint is wrong, a capability is missing or rules conflict, record one issue event with kind `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash` and the step, frame or finding code. In a workspace run `cutwright report <kind> "<text>" --edit edit.yaml`; the station-scoped MCP server refuses its `report` write tool with `CR-E8102`, so put the same one-line report first in your final summary instead of bypassing the guard.
   - Done when the redo reason is answered or the report line is written, with no secret value in either.

6. Finish cleanly.
   - End with two or three sentences for the server and the approver: files changed, notes or redo reason answered, cut ripple and any frame-anchor shift, checks run, and any report line. Never approve the station or edit format knowledge; a person approves every station and a repeatable taste idea goes in your summary for the format owner.
   - Done when the summary is written and the changed files are only the station's allowed files.

## Reference

- **Segment shape.** Each segment has `id`, `source`, `in` and `out` in source seconds, optional `setup`, `skip_before_s`, `skip_after_s`, `atempo`, `expect: {in, out}` and `shots: [{at, layout?, zoom?}]`. `edit/segments.yaml` is the same list as a top-level array.
- **Common findings.** `CR-E3201` expected edge mismatch, `CR-E3301` cut edge not in silence, `CR-E3601` reframe input invalid, `CR-W3601` face zone crop, `CR-E6105` or `CR-E6106` cue anchor or duration after a recut, `CR-E1101` to `CR-E1105` schema and YAML findings, `CR-E8102` refused station write, `CR-E9301` file outside the station list.

## Never

- Cut on transcript word times when the audio says otherwise; measure the edge, and never clip a word, breath, click or verdict across a join.
- Fill a pause with held, cloned or digitally silent frames, or fake a speed change by dropping frames.
- Meet two takes at the same zoom and layout, use animated camera moves between cuts, or blur a transition.
- Move a cut without checking the captions, cues and sound anchored after it, or leave a stale `expect` bound.
- Bypass an MCP refusal, suppress a finding, or approve a station as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-station-look/SKILL.md` for grade, framing and matte after the cut is set.
- Read `../cutwright-edit-reel/references/cut-craft.md` for cut craft; `../cutwright-spec/SKILL.md` for segment keys.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and layout values; `../cutwright-factory/SKILL.md` for server stations, notes and approvals.
- `../cutwright-debug/SKILL.md` when a finding code or failed command needs its fix.
