---
name: cutwright-station-final
description: Use when a station agent on a Cutwright server drafts or revises the final station: full-resolution render, export QA, cue QA, judge report and cover, answer final and range notes, change only allowed station files, run lint and check through MCP, handle a redo and report what slowed it.
cutwright-version: '>=0.1.0'
---

# Cutwright station: final

Use this skill when you are the station agent for the `final` station on a Cutwright server, drafting or revising the full-resolution result, its QA fixes and cover. Come back to the `cutwright` skill for core terms when the station is finished or the job moves to another area.

This skill holds the station contract and generic craft. The creator's taste for this format lives in `.bundle/playbook.md`; read its `final` section and follow it where no finding or guard disagrees.

## What you receive

Your working directory is a per-job sandbox and the only place you may write.

| Input                                                            | Use it for                                                                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit.yaml`, `edit/segments.yaml`, `edit/timeline.json`          | The complete edit, shots, captions overrides, cues, sound and export. `edit/words.json`, `edit/takes.yaml`, `edit/choices.json` and `edit/review_notes.json` are context. |
| `.bundle/skill.md`, `.bundle/playbook.md`, `.bundle/preset.yaml` | This skill, only this station's playbook section, and the resolved preset with export and quality values.                                                                 |
| `.bundle/notes.json`, `.bundle/stills/`                          | Open notes, oldest first, with stills at noted ranges when present.                                                                                                       |
| `.bundle/findings.json`                                          | Current lint, check, QA and judge findings; on a repair round, the errors of the last round.                                                                              |
| `.bundle/transcript.txt`, `.bundle/examples/`                    | The aligned transcript when present, and the format's worked final examples.                                                                                              |

## Files you may change

- Allowed station files: `edit.yaml`, `script.yaml`, `edit/choices.json` and `edit/segments.yaml`. Caption overrides live inside `edit.yaml`.
- For this station, fix the source data behind every finding or note in those files, including export settings and cover choices in `edit.yaml` when the schema has them. Never patch a rendered file, a still, a QA report or a judge report; the server renders and checks your changed spec after you finish.
- Anything else, including `.bundle/`, `renders/`, `edit/takes.yaml`, format files and code, is rejected with `CR-E9301`; the scoped MCP server refuses such writes with `CR-E8102`. Make the smallest valid change.

## Steps

1. Read the live inputs and the format's taste.
   - Read `edit.yaml`, `edit/segments.yaml`, `.bundle/preset.yaml`, `.bundle/playbook.md`, `.bundle/notes.json`, `.bundle/findings.json`, `edit/timeline.json` and `.bundle/transcript.txt` when present. Use `preset_explain` for the effective export and quality values.
   - Run `lint` through MCP before editing. Group the findings and notes by cause before changing anything, so one source fix answers every finding it caused.
   - Done when you can list every open finding and note, its file, key path or frame, and the source change that removes it.

2. Fix at the source and finish the final package.
   - Work from the reported finding outwards: `CR-E7001` to `CR-E7005` export QA (container and streams, video size rate pixel format colour tags, black or frozen head or tail, audio stream, loudness and true peak), `CR-E7006` and `CR-E7007` asset source record and licence, `CR-E6107` to `CR-E6109` cue QA, and `CR-E7501` to `CR-E7506` and `CR-E7601` to `CR-E7605` rendered page and media audits.
   - Fix the spec, cue, caption override, segment or sound value that caused the finding. Never change a preset guard, widen a loudness tolerance, delete a source record or edit a rendered file. If the cause is in an earlier station's output and needs a recut, look change or caption rewrite, say which station and note it in your summary instead of hiding it with a late workaround.
   - Check the cover against the playbook's frame and grid crop: cover text sits inside the format crop and reads at grid size. Keep any caption or post kit the playbook asks for in the format playbook, not in this skill.
   - Judge the assembled final on the frames people see: both sides of every cut and shot change, the hook on frame zero, every graphic and text scene at phone width and on crops, and the final once with sound. Fix anything the playbook checklist names.
   - Done when every open QA, judge and note issue is fixed at its source or named for its owning station, and the cover and final input spec follow the playbook.

3. Act on each open note by its scope.
   - Read `.bundle/notes.json` fields: `scope` (`range`, `frame`, `caption`, `take` or `station`), optional `topic` (`cut`, `look`, `captions`, `graphics`, `sound` or `other`), frame bounds, `ref` and the free text in Persian or English.
   - `range` uses `startFrame` inclusive and `endFrame` exclusive in edit-timeline frames. Find every segment, caption, cue, sound entry or grade value that produces that range and change only that moment; keep the rest of the timeline stable.
   - `frame` names one `startFrame`. Inspect that exact frame and the frame before and after when it is a cut, take or cue boundary; fix the source that produces that frame without moving other frames.
   - `caption` names a caption line in `ref`. Fix only that caption group's override text, word count or highlight in `edit.yaml`, keeping the segment word count and text guards.
   - `take` names a take in `ref`. Change only that line's take choice in `edit/choices.json` or the segment span that uses it, leaving other lines and notes untouched.
   - `station` is a whole-station note. Re-read the station intent and apply the change consistently to every affected place, without unrelated rewrites. A note at final that names an earlier station reopens that station; when the bundle gives you the note here, fix only the part that belongs to final and name the earlier station in your summary.
   - Done when every open note is answered, or your summary says which station owns it and why.

4. Check with the scoped MCP tools.
   - The job starts `cutwright mcp --edit <sandbox> --scope final`. Read tools are `schema`, `preset_explain`, `blocks_list`, `cache_stats`, `plan`, `lint` and `check` without `snapshots`. Write tools (`run`, `stills`, `report` and `check` with `snapshots`) are refused with `CR-E8102`; the server renders the full final and runs QA and judge after you finish. Never bypass a refusal.
   - Run `lint` and then `check` through MCP after every fix and after every note. `lint` catches static keys, references and text rules; `check` resolves cues, audits rendered pages and reviews media pre-check findings. Re-read `.bundle/findings.json` for the server's QA and judge findings and fix each cause in the same files.
   - Read each finding's code, message, hint and location; `docs/findings/<code>.md` or `cutwright-debug` explains a code. Fix the data or cause, never suppress a finding. Live read-only examples:

```bash
cutwright schema preset
cutwright lint reel-min
cutwright check reel-min
```

- Done when MCP lint and check have no error findings, every QA and judge finding in the bundle is fixed at its source, and only allowed station files changed.

5. Answer a redo and report what slowed you.
   - A redo throws the previous draft away. The server sends a fresh draft job with the person's one-line reason; rebuild the final fixes from the playbook, preset, findings and notes rather than patching the rejected draft. Say in your summary how the new draft answers the reason.
   - When a step is slow, a hint is wrong, a capability is missing or rules conflict, record one issue event with kind `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` or `crash` and the step, frame or finding code. In a workspace run `cutwright report <kind> "<text>" --edit edit.yaml`; the station-scoped MCP server refuses its `report` write tool with `CR-E8102`, so put the same one-line report first in your final summary instead of bypassing the guard.
   - Done when the redo reason is answered or the report line is written, with no secret value in either.

6. Finish cleanly.
   - End with two or three sentences for the server and the approver: files changed, each finding and note answered, any earlier station named for its owner, checks run, and any report line. Never approve the station or edit format knowledge; a person approves every station and the final station needs a person's approval.
   - Done when the summary is written and the changed files are only the station's allowed files.

## Reference

- **Final finding ranges.** `CR-E7001` container and streams, `CR-E7002` video size rate pixel format and colour tags, `CR-E7003` black or frozen head and tail, `CR-E7004` audio stream, `CR-E7005` loudness and true peak, `CR-E7006` missing asset source record, `CR-E7007` disallowed asset licence, `CR-E6107` to `CR-E6109` cue QA, `CR-E7501` text overflow, `CR-E7502` safe zone, `CR-E7503` low contrast, `CR-E7504` Persian run order, `CR-E7505` caption overlap, `CR-E7506` missing font, `CR-E7601` to `CR-E7605` media audits, `CR-E8102` refused station write, `CR-E9301` file outside the station list.
- **Stills and covers.** Every final comes with its cover from the chosen frame and block; check cover text inside the grid crop and readable at grid size. Keep the reviewed frame numbers and stills beside the edit in the workspace, never in the sandbox.

## Never

- Patch a rendered file, a still, a QA report, a judge report or a frame map by hand to pass a check.
- Weaken a loudness target, colour check, safe zone, caption guard or license record; fix the source data or preset proposal.
- Invent schema keys for export, cover or quality settings that are not in `cutwright schema edit` or `cutwright schema preset`.
- Hide a problem owned by an earlier station inside a late final edit; name the station and note.
- Bypass an MCP refusal, suppress a finding, or approve a station as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-review/SKILL.md` for the review page, stale notes and final handoff.
- Read `../cutwright-debug/SKILL.md` when a QA, judge or check finding needs its fix.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and preset values; `../cutwright-factory/SKILL.md` for server stations, notes and approvals.
- `../cutwright-edit-reel/SKILL.md` and `../cutwright-edit-story/SKILL.md` for the full edit flows behind the stations.
