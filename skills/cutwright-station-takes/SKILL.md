---
name: cutwright-station-takes
description: Use when a station agent on a Cutwright server drafts or revises the takes station: choose the best take per script line with a reason, answer take notes, change only allowed station files, run lint and check through MCP, handle a redo and report what slowed it.
cutwright-version: '>=0.1.0'
---

# Cutwright station: takes

Use this skill when you are the station agent for the `takes` station on a Cutwright server, drafting or revising the best take per script line. Come back to the `cutwright` skill for core terms when the station is finished or the job moves to another area.

This skill holds the station contract and generic craft. The creator's taste for this format lives in `.bundle/playbook.md`; read its `takes` section and follow it where no finding or guard disagrees.

## What you receive

Your working directory is a per-job sandbox and the only place you may write.

| Input                                                              | Use it for                                                                                                                                       |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `edit.yaml`, `script.yaml`, `edit/takes.yaml`, `edit/choices.json` | The script lines, candidate takes and saved choices. `edit/words.json`, `edit/timeline.json` and `edit/review_notes.json` are read-only context. |
| `.bundle/skill.md`, `.bundle/playbook.md`, `.bundle/preset.yaml`   | This skill, only this station's playbook section, and the resolved preset.                                                                       |
| `.bundle/notes.json`, `.bundle/stills/`                            | Open notes, oldest first, with the stills at their ranges when any exist.                                                                        |
| `.bundle/findings.json`                                            | Current lint, check and QA findings; on a repair round, the errors of the last round.                                                            |
| `.bundle/transcript.txt`, `.bundle/examples/`                      | The aligned transcript when the edit has one, and the format's worked examples.                                                                  |

## Files you may change

- Allowed station files: `edit.yaml`, `script.yaml`, `edit/choices.json` and `edit/segments.yaml`. Caption overrides live inside `edit.yaml`.
- For this station, write the chosen take per line in `edit/choices.json`, keeping its strict shape. Read `edit/takes.yaml` as the candidate manifest, but never edit it: it is regenerated and is outside the allowed write list (`CR-E9301`). Touch `edit.yaml` or `edit/segments.yaml` only when a note needs the matching segment source span.
- Anything else, including `.bundle/`, `renders/`, `edit/takes.yaml`, format files and code, is rejected with `CR-E9301`; the scoped MCP server refuses such writes with `CR-E8102`. Make the smallest valid change.

## Steps

1. Read the live inputs and the format's taste.
   - Read `script.yaml`, `edit/takes.yaml`, `edit/choices.json`, `.bundle/playbook.md`, `.bundle/preset.yaml`, `.bundle/notes.json`, `.bundle/findings.json` and `.bundle/transcript.txt` when present. Open `.bundle/stills/` for stills attached to notes.
   - Run `lint` through MCP before editing to see the current static findings. Use `schema` with kind `edit` when a key is unclear.
   - Done when you can list each script line, its candidate takes and the playbook rules for picking.

2. Choose the best take for every line and say why.
   - Compare every candidate take for a line: wording match to the script, dropped or swapped words, slips, restarts, dead time, energy and delivery, and the picture (gestures, expression, posture, side and continuity). A small slip can lose to a stronger delivery; flag the slip in your reason.
   - Prefer a take that reads whole in one span and ends cleanly, with no verdict word or chatter from the next attempt. Do not choose an `other` range unless the manifest asks for it and the note names it; verify its first and last words against the transcript.
   - Record one choice per script line in `edit/choices.json` with exact keys: `lines.<lineId>` is `{choice: "take", take: <1-based number>, start, end, note}` where `start` and `end` match the manifest take exactly, or `choice: "skip"` with a reason for a line that belongs out of the edit. Keep `answers` for manifest questions unchanged unless a note answers one. Put the short reason for the pick in the choice `note` and repeat one line per pick in your summary.
   - Leave a line's existing valid choice alone when it already answers the brief and playbook; do not churn choices without a reason. Never pick takes for optional lines that were never shot without marking the line `skip` with the reason.
   - Done when every script line has a valid choice or a reason for leaving it unchanged, and the picks match the script, transcript, picture and playbook.

3. Act on each open note by its scope.
   - Read `.bundle/notes.json` fields: `scope` (`range`, `frame`, `caption`, `take` or `station`), optional `topic` (`cut`, `look`, `captions`, `graphics`, `sound` or `other`), frame bounds, `ref` and the free text in Persian or English.
   - `take` names a take id in `ref`. Find its script line in `edit/takes.yaml` and change only that line's choice in `edit/choices.json`; keep the 1-based take number and manifest `start`/`end` exact, and state the reason in the choice `note`.
   - `range` uses `startFrame` inclusive and `endFrame` exclusive in edit-timeline frames. Map it to the lines and takes whose segment or source span covers the range and change only those picks; a changed take may move later timing, so keep the rest stable.
   - `frame` names one `startFrame`. Find the line and take at that frame; change only what produces that moment and check the frame before and after when it is a take boundary.
   - `caption` names a caption line in `ref`; change the take only when the note says the take's spoken words are wrong, and leave caption text to the captions station.
   - `station` is a whole-station note. Re-read the station intent and apply the pick rule consistently to every affected line, without unrelated changes.
   - Done when every open note is answered, or your summary says why a note belongs to another station.

4. Check with the scoped MCP tools.
   - The job starts `cutwright mcp --edit <sandbox> --scope takes`. Read tools are `schema`, `preset_explain`, `blocks_list`, `cache_stats`, `plan`, `lint` and `check` without `snapshots`. Write tools (`run`, `stills`, `report` and `check` with `snapshots`) are refused with `CR-E8102`; the server renders and checks after you finish. Never bypass a refusal.
   - Run `lint` after every choice change. The server output check also validates `edit/choices.json` against `edit/takes.yaml` and refuses a stale take number or mismatched range; fix the choice, not the manifest. Run `check` through MCP when the new take changes cuts, captions or cues, or when `.bundle/findings.json` holds check codes.
   - Read each finding's code, message, hint and location; `docs/findings/<code>.md` or `cutwright-debug` explains a code. Fix the data or cause, never the guard. Live read-only examples:

```bash
cutwright schema edit
cutwright lint reel-min
```

- Done when MCP lint has no error findings, check is clean when it applies, and only allowed station files changed.

5. Answer a redo and report what slowed you.
   - A redo throws the previous draft away. The server sends a fresh draft job with the person's one-line reason; re-read the candidate takes, transcript and playbook and choose again from scratch. Do not keep choices the reason rejects, and say in your summary how the new picks answer the reason.
   - When a step is slow, a hint is wrong, a capability is missing or rules conflict, record one issue event with kind `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash` and the step, frame or finding code. In a workspace run `cutwright report <kind> "<text>" --edit edit.yaml`; the station-scoped MCP server refuses its `report` write tool with `CR-E8102`, so put the same one-line report first in your final summary instead of bypassing the guard.
   - Done when the redo reason is answered or the report line is written, with no secret value in either.

6. Finish cleanly.
   - End with two or three sentences for the server and the approver: files changed, picks made with their short reasons, notes or redo reason answered, checks run, and any report line. Never approve the station or edit format knowledge; a person approves every station and a repeatable taste idea goes in your summary for the format owner.
   - Done when the summary is written and the changed files are only the station's allowed files.

## Reference

- **Choices shape.** `edit/choices.json` is `{lines: {<lineId>: LineChoice}, answers: {<questionId>: {options: [...], note}}}`. A take choice has exact keys `choice: "take"`, 1-based `take`, proxy `start` and `end`, and `note`; `skip` has `choice` and `note`; `other` has `choice`, `start`, `end` and `note`.
- **Common findings.** `CR-E3701` invalid choices or stale take range, `CR-E1101` to `CR-E1105` schema and YAML findings, `CR-E8102` refused station write, `CR-E9301` file outside the station list.

## Never

- Choose a take without a reason tied to wording, delivery or picture, or pick a range that cuts a word or verdict.
- Edit `edit/takes.yaml` or change a candidate's `start`, `end` or take number to fit a choice.
- Answer a note by rewriting caption text or another station's file; fix the pick or state which station owns it.
- Put an em dash or en dash in on-screen text; keep Persian orthography, digits and ZWNJ correct.
- Bypass an MCP refusal, suppress a finding, or approve a station as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-station-rough-cut/SKILL.md` after picks to tighten segments and shots.
- Read `../cutwright-edit-reel/references/picks-gate.md` for the full pick rules and chatter lessons.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and preset values; `../cutwright-factory/SKILL.md` for server stations, notes and approvals.
- `../cutwright-debug/SKILL.md` when a finding code or failed command needs its fix.
