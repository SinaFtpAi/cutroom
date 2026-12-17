---
name: cutwright-edit-reel
description: Use when editing a reel from footage to final in Cutwright: run the flow through the picks gate, write and refine edit.yaml, judge takes and cuts, apply the format playbook, and act on lint, check and QA findings.
cutwright-version: '>=0.1.0'
---

# Cutwright edit reel

Use this skill to edit a reel from raw footage to a checked final. Come back to the `cutwright` skill for core terms, the command map and the rest of the pack.

This skill carries generic craft and guards. The creator's taste lives in the format playbook: read it before planning, not after a draft is rejected.

## What to read

| Read                                                           | When                                                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [references/format-playbook.md](references/format-playbook.md) | Before planning, to find and read the format's taste rules, golden set and rubric sections. |
| [references/picks-gate.md](references/picks-gate.md)           | Before the picks gate, while reading transcripts and chatter, and when reading the choices. |
| [references/cut-craft.md](references/cut-craft.md)             | While writing segments, shots, cues and text, and before showing a draft.                   |
| [references/check-failures.md](references/check-failures.md)   | When lint, check, run or QA reports a finding, or a check fails at review.                  |

Load the skills for every part you will touch before starting: `cutwright-spec`, `cutwright-presets`, `cutwright-captions`, `cutwright-graphics`, `cutwright-blocks`, `cutwright-sound`, `cutwright-grade`, `cutwright-review`, `cutwright-debug` and, on a server, `cutwright-actions` and the station skill. A half-loaded pack causes avoidable review rejections.

## Live commands

Each command prints its JSON Schema or help and changes no files.

```bash
cutwright schema edit
cutwright schema preset
cutwright schema cues
```

## Steps

1. Read the live truth and the format's taste.
   - Read `cutwright.workspace.yaml`, the edit's `edit.yaml` and `script.yaml`, and the resolved preset with `cutwright preset explain <creator>/<kind> --json` (add `--key <keyPath>` for one key).
   - Read `formats/<creator>/<kind>/playbook.md`, its `golden.yaml` and its `examples/`, following [references/format-playbook.md](references/format-playbook.md). Read the playbook section for each station or step you will touch.
   - Treat playbook rules as the creator's taste and this skill as generic craft and guards. A guard or finding always wins over taste; when a playbook rule conflicts with a guard, fix the data and record the conflict.
   - Done when you can name the format's taste rules for this edit and the exact schema and preset keys you will change.

2. Start the edit and put footage in place.
   - Create the edit with `cutwright new reel <creator> <slug>` when it does not exist, then drop footage into the edit's `footage/` folder.
   - Write or refine `edit.yaml`: sources, script, markers, segments, shots, captions overrides, cues, sound and export. Keep every instruction the person gives in a living plan beside the edit, added the moment they say it.
   - Run `cutwright doctor --json` once per session when the machine is unknown, and `cutwright lint <edit> --json` before any heavy work. Fix every error finding at its location before running.
   - Done when lint exits 0 with no error findings and the living plan lists the person's current instructions.

3. Run to the picks gate.
   - Run `cutwright run <edit> --until picks` to ingest, transcribe, align, match takes and stop at the picks gate. Exit code 3 with `CR-I4307` means the gate is waiting; the finding names the exact next command.
   - Edit `edit/takes.yaml` before opening the page: read the full transcript and the chatter, then put verdicts, directions, slips and restarts there (see [references/picks-gate.md](references/picks-gate.md)). Pick on picture and energy as well as wording.
   - Open the page with `cutwright picks <edit> --open` and let the creator choose takes. After any edit to `takes.yaml`, rerun `cutwright picks <edit> --open` (it replaces a stale server) before saving or reading choices. Never pick takes for the person and never bypass the gate.
   - When the person says "read the choices", run `cutwright picks <edit> --read --json`. Notes are instructions. An `other` range is camera time; verify its first and last words against the raw audio before cutting.
   - Done when `edit/choices.json` validates against `edit/takes.yaml`, the person said to read the choices, and the notes are applied to `edit.yaml`.

4. Cut and refine the spec.
   - Put segments and shots in `edit.yaml` using source seconds; the compiler converts to integer frames once. Put caption overrides, cues and sound in the same file.
   - Apply [references/cut-craft.md](references/cut-craft.md): every cut needs a reason, cut edges sit in measured silence, never fill a pause with held or cloned frames or digital silence, every jump cut changes zoom, hard cuts only, and on-screen text says only what the speaker said.
   - Set each segment's `expect` range and the preset cut handles (`cut.handle_in_s`, `cut.handle_out_s`) from measured silence, then run `cutwright lint <edit> --json`.
   - Done when every segment has a reason to follow the last, lint is clean, and every cue and caption anchors to aligned words or declared segments.

5. Run the pipeline and check the draft.
   - Run `cutwright plan <edit> --explain --json` to see nodes, cache hits and misses, then `cutwright run <edit>` to build cut, clean voice, grade, base, matte, captions, graphics, sound, render and QA. Use `--until`, `--from`, `--force`, `--jobs` or `--profile draft|final` only for a smaller step; cached nodes resume.
   - Run `cutwright check <edit> --json` (add `--snapshots` when you need audit stills) and `cutwright qa <edit> --json`. Fix every error finding at its reported file, line, key path, node or frame.
   - When a check fails, read [references/check-failures.md](references/check-failures.md), open `docs/findings/<code>.md`, and use the `cutwright-debug` skill for schema and machine codes.
   - Done when lint, check and QA report no error findings and the plan shows only intended nodes ran.

6. Judge the picture before showing it.
   - Inspect `f-1` and `f` on both sides of every cut and shot change, assembled rather than standalone: framing, character, continuity and no one-frame flash at a take boundary. Check the hook and ending on their exact frames.
   - Judge every graphic and hook at 360 px phone width and on 2x crops for hand and text clearance. Run the sound-off, eyes-closed test on the first 3 s and each graphic moment: picture and text alone must say the idea; voice alone must say the same idea.
   - Watch the final once on a phone with sound. Fix anything the format's quality checklist or the person's notes name.
   - Done when the cut stills, phone-width stills and final playback pass the craft checklist and the living plan has no open instruction.

7. Review and act on notes.
   - On a server, open the edit's final station in the app. Locally, capture stills with `cutwright stills <edit> --at cut` (or `--at anchor`, a frame or seconds) and judge them with the `cutwright-review` skill. Keep notes tied to frames and answer each with what changed.
   - Fix each note in `edit.yaml` or in the files the station allows, rerun the affected step, and update the living plan. Record repeatable taste in the format playbook with its source: in a standalone workspace update the format files; on a server propose the change through `cutwright-actions` (`propose-format-change`) and let the owner decide; never save a format version directly. Keep creator taste out of skills.
   - Done when every note is resolved or answered, checks pass again, and the person approves the draft.

8. Finish clean.
   - Keep source footage, clean audio, edit inputs and one final with its cover and credits. Remove temporary drafts and scratch stills. Never commit footage, renders, audio masters or caches.
   - Report the final paths and every `cutwright report <kind> "<text>" --edit <edit>` event you filed for a slow, missing, wrong or conflicting step; refer to secrets by name and location only.
   - Done when the edit folder is clean and the person has the verified final.

## Next

- Read `../cutwright-review/SKILL.md` after the draft is built for stills, contact sheets, review pages and acting on notes.
- Read `../cutwright-debug/SKILL.md` when any command fails or a finding code is unclear.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-spec/SKILL.md` for `edit.yaml`, `../cutwright-presets/SKILL.md` for presets and formats, `../cutwright-captions/SKILL.md` for caption and RTL rules, `../cutwright-graphics/SKILL.md` and `../cutwright-blocks/SKILL.md` for cues and blocks, `../cutwright-sound/SKILL.md` and `../cutwright-grade/SKILL.md` for sound and colour, `../cutwright-reference/SKILL.md` for pacing study, `../cutwright-edit-story/SKILL.md` for stories, `../cutwright-actions/SKILL.md` for server changes.
