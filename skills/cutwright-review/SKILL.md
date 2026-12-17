---
name: cutwright-review
description: Use when reviewing a Cutwright reel or story before delivery, or acting on review notes: check and QA findings, stills and contact sheets, phone-width and 1:1 crop judging, sync and caption checks, covers, stale notes and approval. Also use when a review page or final station shows a failing QA or judge result.
cutwright-version: '>=0.1.0'
---

# Cutwright review

Use this skill to review a Cutwright draft and move it to an approved final. Come back to the `cutwright` skill for core terms and the command map when the review passes or the job moves to another area.

Review proves the edit on the assembled timeline at the sizes people see. The format playbook holds the creator's taste and quality checklist; this skill holds generic checks, commands and evidence rules. A guard or error finding wins over taste. When a playbook rule conflicts with a guard, fix the data and report the conflict.

## What to read

| Read                                                      | When                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------- |
| `cutwright preset explain <creator>/<kind> --key review`  | To read the active `review.stills` and `review.critic` settings. |
| `formats/<creator>/<kind>/playbook.md`                    | For the creator's quality checklist and taste rules.             |
| `docs/findings/<code>.md`                                 | For any lint, check, QA or review finding.                       |
| `edit/timeline.json`, `renders/stills/`, `renders/check/` | For exact cut frames, captured stills and check snapshots.       |

## Live commands

These commands read a schema, lint and audit an example edit, and change no files. Run them from `examples/` (or prefix paths with `examples/` from the repo root).

```bash
cutwright schema preset
cutwright lint reel-min
cutwright check reel-min
```

## Steps

1. Run the automated gates first.
   - `cutwright lint <edit> --json` checks the static edit before heavy work: schema, references, safe zones and text rules.
   - `cutwright check <edit> --json` runs lint, one browser session on generated layer pages at cue starts and ends, then media audits on an existing rendered final. Add `--at <time|f<frame>>` for extra frames and `--snapshots` to write audit stills under `renders/check/`.
   - `cutwright qa <edit> --json` checks the finished export: container and streams (`CR-E7001`), video size, rate, pixel format and colour tags (`CR-E7002`), black or frozen head and tail (`CR-E7003`), audio stream (`CR-E7004`), loudness and true peak (`CR-E7005`).
   - The `credits` node's asset-source check reports a missing asset source record (`CR-E7006`) and a disallowed licence (`CR-E7007`).
   - Page audits report text overflow (`CR-E7501`), export safe-zone breaks (`CR-E7502`), low caption contrast (`CR-E7503`), wrong Persian caption run order (`CR-E7504`), caption overlap (`CR-E7505`) and a missing page font (`CR-E7506`). Media audits report black or frozen head and tail (`CR-E7601`, `CR-E7602`), loudness pre-check failure (`CR-E7603`), browser failure (`CR-E7604`) and media audit failure (`CR-E7605`).
   - Cue checks report word-timing misses over one frame (`CR-E6109`), same-layer overlap (`CR-E6107`), crops outside the safe area (`CR-E6108`), unresolvable anchors (`CR-E6105`) and duration rule breaks (`CR-E6106`). Fix the data at the reported location or frame, then rerun the affected node or command. Never patch rendered files or suppress a finding.
   - Done when lint, check, cue QA and export QA report no error findings, and every warning is read or fixed.

2. Capture and read exact frames.
   - `cutwright stills <edit> --at cut --at anchor --at 0.5 --json` captures PNGs from the published final into `renders/stills/`. Values are seconds, `f<frame>`, `cut` (first frame after each cut) or `anchor` (edit markers). Cut and anchor values need the measured timeline beside the final; seconds and frame values name the final directly. Add `--at f<frame>` for exact frames from `edit/timeline.json`.
   - Inspect `f-1` and `f` on both sides of every cut, shot change (2026-11-19) and take boundary (2026-11-06), on the assembled timeline rather than standalone renders. A video model can miss a one-frame flash (2026-11-06), and a still picked at a graphic moment is no substitute for the cut pair (2026-11-19).
   - Find exact frames on numbered sheets coarse then one frame, and check every in and out on one sheet before building (2026-11-03). Contact sheets put frame labels below the tiles (2026-10-22), use one decoder (2026-11-03), skip previews and pattern generators so the sheet stays small, and check the 360 px downscale (2026-10-27).
   - Sheet every clip before choosing, including clips with no transcript; the shot under a sound cue must show that action (2026-11-03).
   - Confirm every flag from a small model or tiny contact sheet on a larger still before acting: small sheets misread rooms and timestamps (2026-10-31).
   - When checking a dimmed or transparent element, count alpha per frame rather than trusting the sheet tile, because `tile` drops alpha and makes a dimmed object look full bright (2026-10-22).
   - When the person sends a screenshot of a frame, match that exact moment by pose and gesture, not frame 0. Never overwrite a file to resend it; write a new name (2026-10-23).
   - Done when every cut, shot change and flagged frame has been read on its exact frame numbers, including the frame before and after each change.

3. Judge at the sizes and crops people see.
   - Judge the hook at 360 px wide (2026-11-04) and every graphic and text scene at 360 px wide: type below 36 px and nodes under 20 px vanish at phone width, and bold readable type reads better than subtle depth effects at that size (2026-11-27, 2026-10-21). Judge screen text and props at full size before accepting a shot (2026-11-03, 2026-11-04); an angled monitor at high ISO blooms and tilts unreadable.
   - Verify every changed scene at 1:1 layer resolution before a full render (2026-11-27).
   - Judge faces on 1:1 crops of the hardest frames, not only at phone size (2026-11-18). Check hand, card and text clearance on 2x crops (2026-11-14, 2026-10-21): a fingertip overlap is invisible at phone width.
   - Check head-top framing on the closest frame of every punch shot: a tight zoom on a leaning speaker can cut the mouth off (2026-11-27).
   - A crop that cuts away the action is a fail. A flow median near zero on a forward move or flat wall proves nothing, so read those cuts from stills (2026-11-01).
   - Check first caption opacity, fixed transition frames against measured word onsets, and cue entries on their exact frames (2026-11-17).
   - Done when every scene, cut pair, face crop, hand and text clearance, hook and overlay passes at 360 px, 1:1 and 2x as applicable.

4. Check sync and sound on the assembled final.
   - On a mixed track, an onset detector can match the voice. Verify the effect's source sample peak and the mixer delay before moving it, and keep source peak distinct from mixed-track onset in the review (2026-11-06).
   - Watch the final once on a phone with sound. Run the sound-off, eyes-closed test on the first 3 seconds and each graphic moment: picture and text alone say the idea, and voice alone says the same idea.
   - Compare repeat renders on the same decoded frame range; check colour metadata and regional luma through the grade check, not by eye alone.
   - Done when picture, voice, music, effects and sound cues agree on the exact frames, and the phone watch and sound-off test pass.

5. Treat video-model notes as leads, not proof.
   - A video model sampling about one frame a second is useful for pacing, framing and picture notes, never for frame-level sync (2026-11-04). Send 24 fps material, because a 12 fps copy missed 1 to 3 frame flashes and called a static shot shaky (2026-11-03).
   - Confirm every flag on exact frames and larger stills before editing. The read-only critic (`review.critic`) scores moments and never approves; use it to find moments, then judge them yourself on frames.
   - Done when every critic or model flag has a frame-verified disposition.

6. Act on notes and keep the approval honest.
   - The review page in the app is the final station: full-resolution player with frame stepping, stills strip at cuts, export QA, cue QA and judge findings linked to frames, the cover, and approve with one confirmation. A note created at final names the earlier station it reopens. On a server, add a station note with `cutwright station note <edit> <station> --range <a-b> "<text>"` or `--frame <n>`.
   - Only a person approves a station; an agent never approves. Hand the checked draft to the person and wait.
   - Notes bind to a draft frame map by frame content hash: they survive a rebuild at the same frame and are marked stale (`frame_content_changed` or `frame_missing`) when that frame changes or disappears. Re-check every stale note on the current draft and resolve or reopen it with what changed. Note statuses are `open`, `resolved` and `reopened`; every transition keeps its author and history.
   - An approval binds the reviewer's snapshot of render, source, segment, crop and note-frame hashes; any later change invalidates it with a named reason. Never approve an overwritten render in place, and re-approve only after the changed frames are checked again.
   - Legacy timestamp notes import to the nearest frame and carry `ambiguous` and its reason; timestamps accept seconds, frame timecodes such as `00:12:15` and `mm:ss.frac` such as `01:23.450`. Review ambiguous notes on the frames they name.
   - Fix each note at its cause in the edit or station files, rerun the affected step, and answer the note with what changed. Record repeatable taste as a new format version, not in a skill. Use `cutwright report slowed|wrong|missing|conflict "<text>" --edit <edit> [--at <value>]` when a review step is slow, wrong, missing or conflicting, or `idea` when the person asks for a new capability.
   - Review findings use `CR-E7401` for a corrupt notes file or frame map, `CR-E7402` for an invalid note, draft, frame, region or timestamp input, `CR-E7403` for a review pack that could not be written and `CR-E7404` for a notes lock or file operation failure.
   - Done when every note is answered, every stale note is re-checked, no approval is invalidated, and the person has approved the checked final.

7. Ship the cover and the record.
   - Every final comes with its cover from the chosen frame and block (`cover` node). Check cover text sits inside the format's grid crop and reads at grid size (2026-11-15). Provide any caption or post kit the format playbook asks for with the final; keep its wording and hashtags in the format playbook, not in this skill.
   - Leave the review pack and `renders/` with the final; keep `edit/review_notes.json` and `review_frame_maps/` with the edit. Remove scratch stills and temporary files. Never commit renders, masters, footage or secrets.
   - Done when the final, cover and notes are present, clean and traceable to the approved version.

## Reference

- **Review preset.** `review.stills` lists named sets such as `cuts`, `anchors` and offsets such as `0.5s`; `review.critic` turns the read-only critic on or off. Read the effective values with `cutwright preset explain <creator>/<kind> --key review`.
- **Stills and sheets.** `cutwright stills` writes `renders/stills/still-<frame>.png` atomically, holds the heavy lock and caps each ffmpeg extraction at 512 MB. Check snapshots (`--snapshots`) land under `renders/check/`; `cutwright check` does not acquire `FileLocks` and caps its media-audit ffmpeg calls at 1024 MB.
- **Review notes files.** `edit/review_notes.json` holds drafts, notes and approvals; per-draft frame maps sit in `edit/review_frame_maps/`. The store locks with a short lease and takes over a stale lock safely.
- **Feedback and issues.** Standalone picks changes and picks notes append feedback events to `.cutwright/feedback.jsonl`; on a server, station notes record feedback rows in the `feedback_events` table. Standalone review-note feedback is pending F-67. Issue events land in `.cutwright/issues.jsonl` and group by fingerprint. `cutwright report` kinds are `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea` and `crash`.

## Never

- Approve a station or final yourself; a person approves every station.
- Trust a video model or a tiny contact sheet for frame-level sync or a final verdict.
- Patch rendered output, stills, review notes or frame maps by hand to pass a check; fix the source data or rerun.
- Overwrite a final or still to resend it; write a new name or version.
- Skip, loosen or suppress a guard or finding to get a pass; report a wrong hint with `cutwright report wrong`.
- Copy creator taste into a skill; it belongs in the format playbook.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-debug/SKILL.md` when a finding code or failed command needs its fix.
- Read `../cutwright-edit-reel/SKILL.md` when review sends the work back to the cut, or `../cutwright-station-final/SKILL.md` when reviewing a station draft on a server.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-captions/SKILL.md` for caption text, Persian and RTL rules.
- `../cutwright-graphics/SKILL.md` and `../cutwright-blocks/SKILL.md` for blocks, cues and screen text placement.
- `../cutwright-sound/SKILL.md` and `../cutwright-grade/SKILL.md` for sound sync, loudness and colour checks.
- `../cutwright-presets/SKILL.md` for review preset keys and format playbooks.
- `../cutwright-judge/SKILL.md` for the judge rubric and output.
