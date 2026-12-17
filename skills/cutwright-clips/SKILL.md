---
name: cutwright-clips
description: Use when cutting short vertical clips from a long Cutwright edit: find non-overlapping clip candidates from the aligned transcript with the clip finder, review their scores, reasons, sentence edges and crops, and create one reel edit per chosen candidate entering at the takes station.
cutwright-version: '>=0.1.0'
---

# Cutwright clips

Use this skill when a long edit should produce short-form vertical clips. Come back to the `cutwright` skill for core terms when the clips are built or the job moves to another skill, and read `../cutwright-edit-youtube/SKILL.md` when the source edit is a YouTube video.

The clip finder reads a long edit's aligned transcript, groups words into sentences, scores contiguous sentence windows on a five-part rubric and greedily keeps non-overlapping winners. Each candidate carries its source-time range, frame bounds, score breakdown, spoken text, sentence spans, chosen crop and a reason. Chosen candidates become one reel edit each, cut from the same source media, entering the line at station 2 (`takes`) because the range, hook and crop were already decided.

## What to read

| Read                                                             | Use it for                                                                    |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [references/clip-selection.md](references/clip-selection.md)     | The scorer, candidate manifest fields, crop choices, guards and common fixes. |
| `formats/<creator>/reel/playbook.md` and `rubric.md`             | The reel format the new clip edits inherit and its taste rules.               |
| `../cutwright-edit-reel/SKILL.md`                                | How each built reel then runs through takes, cuts, captions and final.        |
| `../cutwright-spec/SKILL.md` and `../cutwright-presets/SKILL.md` | Edit schema and preset values the built reels use.                            |
| `../cutwright-review/SKILL.md`                                   | How to judge candidates and the built clips with stills and review notes.     |
| `../cutwright-debug/SKILL.md`                                    | Finding codes such as `CR-E4307`, `CR-E2110` and `CR-E2001`.                  |

## Live commands

These commands read schemas and change no files. Run them from `examples/` or prefix the path with the workspace.

```bash
cutwright schema edit
cutwright schema preset
```

## Steps

1. Use a long edit whose transcript is aligned.
   - The finder runs over an aligned transcript (`words` data) from a long edit, such as a `kind: youtube` edit after its align step. It accepts optional face-track spans only when a producer supplies classified visual spans; without them every candidate is marked for a manual crop check.
   - Confirm the long edit's frame rate: candidate frame bounds are derived at that rate, while source-edge cutting uses seconds.
   - If this checkout exposes no clip command or registered `make-clips` action, do not write code or call internal Python modules by hand. When the task supplies an aligned transcript fixture such as `clip-fixtures/transcript.json`, apply the finder and builder contracts below to that fixture: write `clip-candidates.json` and the chosen `clips/<candidate-id>/edit.yaml` from the contract, and record `cutwright report missing "clip finder command" --edit <long-edit>`. Otherwise record that report and hand the gap to a person.
   - Done when the long edit has a current aligned transcript and you can name its output frame rate and source media path, or the supplied fixture and its sentence spans are ready to use.

2. Find candidates inside the length window.
   - Defaults are a 25 to 50 second window, up to 3 non-overlapping candidates and a minimum 0.5 rubric score. The rubric scores hook strength, standalone sense, speech density, payoff and alignment clarity, with each candidate carrying a readable reason such as `hook=0.95, standalone=0.90`.
   - Edges sit on sentence boundaries and are padded into the gap outside the first and last boundary words so a cut never lands inside a word. Candidates never overlap and stay inside the requested window.
   - Low alignment confidence rejects a window instead of promoting a badly timed clip; an inverted window fails with `CR-E4307`.
   - From a supplied transcript fixture, use its `segments` sentence spans the same way: pick contiguous sentence windows inside 25 to 50 seconds, start and end on sentence boundaries, keep scores 0 to 1 and a reason containing a `hook` component, make non-overlapping candidates with unique ids and write them as `{ "candidates": [...] }` in `clip-candidates.json`.
   - Done when you have candidate ids, source ranges, durations, scores, hook scores, reasons, sentence spans and crop metadata, and every candidate starts and ends on a phrase edge.

3. Review the candidates before building anything.
   - Read each candidate's text and reason, watch its range, and judge the hook, self-contained promise and payoff yourself; a score is a lead, not a verdict.
   - Treat `needsManualCheck` and `editor-override-needed` as a required crop review. Prefer a talking-head 9:16 face-track crop when the face fills the frame, and keep faces and hands inside the vertical safe bands; never invent a crop because a number looked high.
   - Choose only non-overlapping candidates with unique ids, positive ranges and every sentence span inside its candidate. Empty choices, duplicate ids, overlapping ranges and out-of-range sentences fail with `CR-E4307`.
   - Done when the chosen candidates are named with their ids, ranges and reasons, and a person has agreed to which clips to make.

4. Build one reel edit per chosen candidate.
   - The `make-clips` builder turns each chosen candidate into a schema-valid reel edit: one segment per sentence span in order, or one segment over the full candidate range when the manifest has no sentences; the title is the opening sentence; the preset, source id and source path must be non-empty.
   - Every built clip reuses the same long-edit source media and enters the station line at station 2, `takes`; it records that entry station in the result so the line skips the script step.
   - Each built edit is parsed with the edit schema before it is written. Fix the candidate manifest, preset or source fields and retry; never hand-edit a built reel to bypass the schema.
   - When no `make-clips` action exists but the task supplies an aligned transcript fixture, write the chosen candidate's edit from these contract fields: `clips/<candidate-id>/edit.yaml` with `kind: reel`, the reel format preset (for example `demo-en/reel`), source id `A`, one segment per candidate sentence span in order, and the source footage copied beside it.
   - Done when each chosen candidate has one schema-valid reel edit whose segments lie inside the candidate, with its candidate id and entry station recorded.

5. Lint, render and check each clip.
   - Write the built edit at the reel format's path with its source footage available, then run `cutwright lint <clip-edit> --json`, `cutwright plan <clip-edit> --explain --json`, `cutwright run <clip-edit>`, `cutwright check <clip-edit> --json` and `cutwright qa <clip-edit> --json`.
   - Use the reel format preset and playbook; change nothing in the long edit when refining a clip. A missing or invalid candidate range is fixed in the manifest and rebuilt, never patched in the reel.
   - Inspect stills at the first and last frame of every segment, the hook and the vertical safe bands; remove any clip that does not stand alone from its first sentence.
   - Done when lint, check and export QA report no error findings, the clip passes safe-zone and visibility checks at phone width, and the person has approved the clips they keep.

6. Report and hand back.
   - Name the candidate ids made, their reason lines, each reel edit path and the entry station, plus any candidate rejected for low score, weak hook or a bad crop, with the reason.
   - Record a slow, missing, wrong or conflicting step with `cutwright report <kind> "<text>" --edit <long-edit>`; refer to secrets by name and location only.
   - Done when the kept clips are checked, the rejected candidates are explained, and the long edit is unchanged.

## Reference

- **Defaults.** `minDurationSeconds` 25, `maxDurationSeconds` 50, `topN` 3, `minScore` 0.5; the duration window must keep the minimum strictly below the maximum.
- **Candidate fields.** `id`, `startSeconds`, `endSeconds`, `durationSeconds`, `startFrame`, `endFrame`, `score`, `hookScore`, `hookWindow`, `safeZone9x16`, `reason`, `result`, `text`, `segmentIndices`, `selectedCrop`, `sentences`. Each sentence carries `startSeconds`, `endSeconds` and `text`.
- **Crop modes.** A dialogue or talking-head window with enough face coverage earns `face-track 9:16`; a screen or B-roll window with little talking-head coverage fits the full frame; anything else needs a person to confirm the crop.
- **Findings.** `CR-E4307` invalid clip window, choice, candidate range, sentence range, source field or built edit; `CR-E2110` bridge request lacks its transcript input; `CR-E2001` the clip finder process failed, with its output in the finding data; `CR-E2002` it timed out.

## Next

- Read `../cutwright-edit-reel/SKILL.md` to take each built reel from station 2 to final.
- Read `../cutwright-review/SKILL.md` to judge candidates and clips on stills and phone-width crops.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-edit-youtube/SKILL.md` for the long YouTube source edit.
- `../cutwright-spec/SKILL.md` for the reel edit keys and `../cutwright-presets/SKILL.md` for the reel preset and playbook.
- `../cutwright-debug/SKILL.md` for finding codes and failed commands.
