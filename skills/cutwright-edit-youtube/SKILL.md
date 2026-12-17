---
name: cutwright-edit-youtube
description: Use when editing a long 16:9 YouTube video in Cutwright with chapter markers and a thumbnail: plan chapter starts on topic changes, write kind youtube edit.yaml, render the export, and check chapters, thumbnail and safe zones.
cutwright-version: '>=0.1.0'
---

# Cutwright YouTube edit

Use this skill when an edit is a long 16:9 video for YouTube, from footage to a checked export with chapters and a thumbnail. Come back to the `cutwright` skill for core terms when the export is ready or the job moves to another skill.

A YouTube edit is `kind: youtube` with an export profile of `youtube` and a `youtube` section in its preset. It uses the same pipeline as a reel: takes and the picks gate for scripted lines, then cuts, look, captions, graphics, sound and final. The differences are 16:9 delivery, chapter metadata and a thumbnail frame. The creator's taste lives in the format playbook; this skill holds the generic contract and guards.

## What to read

| Read                                                                 | Use it for                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [references/chapters-thumbnail.md](references/chapters-thumbnail.md) | Chapter rules, preset keys, rough-cut and final station facts, and common fixes. |
| `cutwright schema edit` and `cutwright schema preset`                | Exact `chapters` and `youtube` keys at the boundary.                             |
| `cutwright preset explain <creator>/youtube`                         | Effective 16:9 geometry, safe zone, chapter switch and thumbnail settings.       |
| `formats/<creator>/youtube/playbook.md`, `rubric.md`, `golden.yaml`  | The creator's chapter, opening and thumbnail taste and approved bar.             |
| `../cutwright-edit-reel/SKILL.md`                                    | The full editing flow for scripted lines, takes, cuts, captions and review.      |
| `../cutwright-spec/SKILL.md` and `../cutwright-presets/SKILL.md`     | Edit keys, preset layers and format files.                                       |
| `../cutwright-review/SKILL.md` and `../cutwright-debug/SKILL.md`     | Stills, review notes and finding fixes.                                          |

## Live commands

These commands read schema or example files and change no files. Run them from `examples/` or prefix the path with the workspace.

```bash
cutwright schema edit
cutwright schema preset
```

## Steps

1. Confirm the format and its YouTube settings.
   - Read `cutwright.workspace.yaml`, the edit `edit.yaml`, the format playbook, rubric and golden set, and run `cutwright preset explain <creator>/youtube --json`.
   - Confirm `kind: youtube`, `export` includes `youtube`, `format.width` and `format.height` are 16:9, `graphics.safe_zone` is `youtube`, and note `youtube.chapters_enabled`, `thumbnail_width`, `thumbnail_height` and `thumbnail_at_s`.
   - `cutwright new` scaffolds only reel and story edits on this CLI, so copy a demo YouTube edit folder or write the edit files by hand and run `cutwright lint`.
   - Done when you can name the delivery size and rate, chapter switch, thumbnail time and the playbook rules for opening, chapters, captions and graphics.

2. Plan the chapters before cutting.
   - Give each chapter one idea, one example and a plain transition; start chapter one at output time `0` and start every later chapter on a topic change, strictly increasing.
   - Keep chapter titles short and factual; never invent a topic the video does not cover. Titles are embedded in export metadata, so keep them plain text with no em dash or en dash.
   - Keep a short beat at each chapter change so the viewer can reset, and let the preset `cut.chapter_gap_s` guide that cut.
   - Done when every chapter start maps to an output-timeline second, the first is `0`, the starts strictly increase, and each title matches a topic change.

3. Write and lint the edit spec.
   - Set `kind: youtube`, `preset: <creator>/youtube`, sources, segments, shots and captions like a reel. Put `chapters` as a list of `{title, at}` entries with `at` in output-timeline seconds; chapters are refused on reel or story edits.
   - Set `youtube.chapters_enabled: false` only for a deliberate chapterless export, and say why in the report; by default a YouTube edit carries chapters.
   - Use `overrides` only for a one-edit exception; change the creator preset for a format-wide value. Keep every cue inside the `youtube` safe zone and clear of the bottom progress area.
   - Done when `cutwright lint <edit> --json` exits 0 with no error findings and the edit lists every chapter start in order.

4. Run to the picks gate and finish the cut.
   - Follow the reel flow through `cutwright run <edit> --until picks`, edit `edit/takes.yaml`, open the picks page, and apply the person's choices. Never pick takes for a person or bypass the gate.
   - Cut repeated setup and false starts, anchor every caption to spoken words and every cue to a word, segment, frame or marker, and record every non-footage asset in `asset_sources`.
   - Done when `edit/choices.json` matches `edit/takes.yaml`, the person approved the choices, and lint is still clean.

5. Render and check the final.
   - Run `cutwright plan <edit> --explain --json`, then `cutwright run <edit>`. The encode finishes with the `youtube` export profile, the `chapters` node embeds chapter metadata and stamps a chapter list with description timestamps, and the `thumbnail` node extracts the frame at `thumbnail_at_s` to the exact preset size with fit-and-pad, never crop.
   - Run `cutwright check <edit> --json` and `cutwright qa <edit> --json`; fix every error finding at its file, key path, node or frame. A chapter finding (`CR-E3003`) means the list is empty, a title is blank, the first start is not `0`, starts repeat or a start is past the end.
   - Inspect stills on both sides of chapter cuts, the opening frame, the chosen thumbnail, and captions and graphics inside the 16:9 safe zone at phone width. Confirm the thumbnail keeps the speaker's framing.
   - Done when plan, check and export QA report no error findings, the rendered video has chapter metadata and a thumbnail at the preset size, and the stills pass the playbook checklist.

6. Act on notes and deliver.
   - On a server, answer range or frame notes through the station line and the action registry; a person approves every station. Locally, capture stills and fix notes in `edit.yaml`.
   - Report slow, missing, wrong or conflicting steps with `cutwright report <kind> "<text>" --edit <edit>`; never include a secret value.
   - Done when every note is resolved or answered, checks pass again, the final is published under the edit's renders folder, and the format taste stays in the playbook.

## Reference

- **Chapters.** `chapters` is allowed only when `kind: youtube`; it is non-empty, every title is non-blank, the first `at` is `0`, starts strictly increase and each start is before the video's last frame. The rough cut shows the list and the export metadata carries it; when `youtube.chapters_enabled` is true, an enabled export without chapters fails compile.
- **Thumbnail.** `youtube.thumbnail_width` and `youtube.thumbnail_height` default to 1280 and 720; `youtube.thumbnail_at_s` defaults to `0` and converts to a whole output frame. The node fits the picture inside the size and pads the remainder, so faces are never cropped by a mismatched aspect.
- **Safe zone.** `graphics.safe_zone: youtube` keeps text and graphics inside the 16:9 safe margins and clear of platform overlays. Cue QA and page checks report overflow and safe-zone faults (`CR-E7501`, `CR-E7502`).
- **Common fixes.** `CR-E3003` chapter bounds or title; `CR-E1104` invalid edit values; `CR-E5201` Persian thousands separator; `CR-E5202` em or en dash; `CR-E7709` unsigned final; `CR-E7710` to `CR-E7729` framing, label, safe-zone, motion, unspoken-number, still-parity and browser-crash guards.

## Next

- Read `../cutwright-review/SKILL.md` to review the YouTube draft and answer notes.
- Read `../cutwright-clips/SKILL.md` when short vertical clips should be cut from this long edit.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-edit-reel/SKILL.md` for the scripted reel flow shared with YouTube edits.
- `../cutwright-spec/SKILL.md` for `edit.yaml` keys and `../cutwright-presets/SKILL.md` for preset and format files.
- `../cutwright-captions/SKILL.md` for caption and RTL text and `../cutwright-debug/SKILL.md` for finding fixes.
