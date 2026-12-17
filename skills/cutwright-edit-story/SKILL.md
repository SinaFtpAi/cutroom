---
name: cutwright-edit-story
description: Use when editing a story from footage to a finished export in Cutwright. Covers planning segments on measured phrase edges, writing edit.yaml for kind story, reading the format playbook, running lint, plan, run and QA, and checking stills and findings.
cutwright-version: '>=0.1.0'
---

# Cutwright story edit

Use this skill when you edit a story from raw footage to a finished export. Return to the `cutwright` skill for core terms and the command map when the story is done or the job moves to another skill.

A story uses the same pipeline as a reel with fewer steps. By default it skips takes matching and the picks gate, keeps the matte off, and finishes with `audio-chain` then `encode-final` instead of the reel mix and encode tail. Transcribe and align first, then cut on measured phrase edges: transcript word times, especially from a cloud engine, can be spread across a whole phrase and are never cut points.

## What to read

| Read                                                               | Use it for                                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `cutwright schema edit` and `cutwright schema preset`              | Exact keys and value rules for the files you write.                             |
| `cutwright preset explain <creator>/story`                         | Effective preset values and which layer set each one; add `--key <keyPath>`.    |
| `formats/<creator>/<kind>/playbook.md`, `rubric.md`, `golden.yaml` | The format's taste rules per station and the approved bar for this story.       |
| `presets/<creator>/story.yaml`                                     | The story preset the edit inherits from; change it only for a format-wide rule. |
| `../cutwright-captions/SKILL.md`                                   | Captions, word overrides, Persian and RTL text.                                 |
| `../cutwright-graphics/SKILL.md`                                   | Graphics cues and cards when the format asks for them.                          |
| `../cutwright-sound/SKILL.md`                                      | Music bed, sound effects and loudness.                                          |
| `../cutwright-review/SKILL.md`                                     | Stills, cut checks and review notes.                                            |
| `../cutwright-debug/SKILL.md`                                      | Any finding code or command failure.                                            |

## Live schema commands

```bash
cutwright schema edit
cutwright schema preset
```

## Steps

1. Orient in the format and the edit.
   - Read `cutwright.workspace.yaml`, the edit's `edit.yaml`, its story preset, and the format playbook, rubric and golden set.
   - Run `cutwright schema edit`, `cutwright schema preset` and `cutwright preset explain <creator>/story --json`.
   - Treat the playbook as the taste source; do not copy one creator's taste into the edit spec or a skill.
   - Done when you can state the story's required order, length, caption style, sound and graphics rules, and every effective preset value you rely on.

2. Read the footage and words before planning cuts.
   - Watch every source at full size and note what the screen, hands and props do; a strong story beat is often already in the picture or action.
   - Run `cutwright plan <edit> --explain --json`, then `cutwright run <edit> --until <align node>` to ingest, transcribe and align. A story runs on CPU: ffmpeg cuts need no GPU, and cloud transcription is used only when the preset sets `transcribe.engine: gemini`.
   - Read the transcript for meaning and the warning `CR-W5101` for words that start late. With a cloud engine, word times are spread over each phrase; cut on phrase edges measured from the audio, not on single word times.
   - Done when you have the full transcript, the source footage mapping, and a candidate segment list in story order.

3. Cut on measured phrase edges.
   - Start each cut from measured silence on the raw mic. `cut-plan` applies its fixed 100 Hz measurement highpass and the preset's silence threshold, minimum silence and handles: in is the first speech onset minus `cut.handle_in_s`, floored to the frame grid; out is the last speech offset plus `cut.handle_out_s`, ceiled and capped at the file end. Set segment `in` and `out` around each phrase so the measured edge lands in silence. No clipped word, breath, click or verdict word crosses a join.
   - Use `skip_before_s` and `skip_after_s` to drop a count-in, spoken countdown or tail blip inside a segment. Set `expect: {in, out}` for an edge already settled; a mismatch stops the run with `CR-E3201`, and an editor decides the edge from the silence lines in the finding data (step 6 shows the `--json` read), never a silent new rule.
   - Order segments as one story arc: open on the particular moment, then setup, the main point and the call to action, or the order the playbook sets. Every cut needs a reason: a new idea, a move, an answer or a payoff. Use hard cuts by default, and skip transitions, music, graphics and grade when the format asks for a simple story.
   - Alternate gentle framing with a slight zoom, for example 1.0 and 1.12, so two hard cuts from the same framing do not read as a jump cut. Keep head room and check face, chin and hands after each zoom.
   - Done when every segment has a source span, a cut reason and valid shots, and any uncertain edge is settled from measured silence lines.

4. Write the story edit spec.
   - For a new story run `cutwright new story <creator> <slug>`; it creates the folder layout, starter `edit.yaml` and preset when missing, and lints clean.
   - Keep `kind: story` and `export: [story]`; list each footage source and inline segment with a stable id such as `L01`. Write times in source seconds. Leave out `takes`, `choices` and `script` unless the format needs them; a story does not need takes matching.
   - Write only what the format asks. Add `captions.overrides` only for words that differ from the spoken words, with the segment word count intact (`CR-E5301`). Add cues only when the playbook asks for graphics, using reusable HyperFrames blocks rather than edit-local renderer code. Add a music bed or effects only when specified, and keep the voice chain fixed to the creator preset (automated chain-lock and voice-quality QA is planned in `P6.12`). Record every non-footage asset in `asset_sources` with its licence and credit (`CR-E7006`, `CR-E7007`).
   - Use `overrides` only for a one-edit exception; change the creator preset for a format-wide value.
   - Done when `cutwright lint <edit> --json` exits 0 with no error findings.

5. Lint and plan before heavy work.
   - Fix every lint finding at its file, line and key path. Errors for an em or en dash (`CR-E5202`), a Persian thousands separator (`CR-E5201`) or a caption override word count (`CR-E5301`) are fixed in the data, never suppressed.
   - Run `cutwright plan <edit> --explain --json` and check the node list, target and cache hits and misses. Takes matching and the picks gate stay out unless the edit asks for them; the matte stays off unless the preset turns it on. The story finish is `audio-chain` then `encode-final`, followed by export QA, cue QA, stills and the review pack.
   - For `CR-E3301` move the edge back into measured silence. `plan` does not run `cut-plan`; a `CR-E3201` edge stop happens at run, where step 6 shows how to read its silence lines. Do not lower guards or widen an expectation to pass.
   - Done when lint and plan exit 0 and you can name every node and target the run will execute or reuse.

6. Run and finish the story.
   - Run `cutwright run <edit>`; cached nodes resume after a stop. Use `--until <node>` for a smaller step, `--from <node>` to resume after a change, and `--force <node>` to redo one node. The run writes temporary outputs and publishes the final only after checks pass. A `CR-E3201` stop does not print its silence lines in human output (only severity, code, location, message and hint); the lines live in the finding data, so rerun with `cutwright run <edit> --json` and read `silenceLines` to decide the segment edge.
   - Run `cutwright qa <edit> --json` after the run. Export QA checks container, frame count, colour tags, head and tail, loudness and true peak (`CR-E7001` to `CR-E7005`), records the preset-declared and applied voice chain in the report, and fails a silent chain swap (`CR-E7008`), a forbidden voice enhancer (`CR-E7009`), speech-gap tail energy (`CR-E7010`), uncorrelated stereo voice (`CR-E7011`) and spectrogram delta against raw (`CR-E7012`); cue QA checks cue timing and safe areas.
   - The story master lands at -14 LUFS integrated and true peak at or below -1.5 dBTP from `sound.master` in the preset. Fix the cause of a loudness or peak finding in the mix or preset, not by moving the target.
   - Done when `cutwright run` and `cutwright qa <edit> --json` exit 0 and the final is published under the edit's renders folder.

7. Inspect the picture and text before delivering.
   - Capture stills at every cut and at least one middle moment: `cutwright stills <edit> --at cut --at 0.5 --json`. Check both sides of each cut, face and head room at each zoom, hands, props and screen text at full size, and captions and cards at phone width.
   - For captions, confirm the words are what was said and the timing matches speech on the final audio. Cloud phrase times can compress a long line into a short window; re-transcribe a caption window when times look spread. Check Persian and mixed text reads right to left. Follow `cutwright-captions` and fix data or preset, not rendered text.
   - Watch the final once at phone size, with sound off and eyes closed. Check for a black or frozen head or tail (`CR-E7601`, `CR-E7602`), unsafe placement (`CR-E7502`), caption overlap (`CR-E7505`) and text overflow (`CR-E7501`). `cutwright check` also reports unspoken numbers (`CR-E7724`), static holds (`CR-E7722`), still-to-video parity (`CR-E7728`) and an unsigned final (`CR-E7709`), and turns a browser crash during still capture into a hard stop (`CR-E7729`). Do not continue blind if browser still capture fails.
   - Done when every cut, caption, card and audio join has been inspected and no error finding is open.

8. Act on a finding or redo.
   - Read the code, message, hint and location first; open `docs/findings/<code>.md` or use `cutwright-debug` when the fix is unclear.
   - Fix the source data or the smallest upstream node, then rerun from that node. Never patch cached outputs, weaken a guard or delete a failing test.
   - Record a repeatable tool or hint problem with `cutwright report wrong "<text>" --edit <edit>`; use `missing`, `crash` or `conflict` when those fit better.
   - Done when the finding is gone, `cutwright lint <edit> --json` is clean, and `cutwright qa <edit> --json` still passes.

9. On a server, work through the station line.
   - A story format defaults to the stations `script`, `rough-cut`, `captions`, `graphics-sound` and `final`; takes and look are skipped.
   - Read the format playbook section for the station you draft and use the matching station skill. Change server data only through the action registry (`cutwright-actions`); a person approves every station (`cutwright-factory`).
   - Done when your draft is saved as a new version with its reason and no station approval was made by an agent.

## Never

- Cut from transcript word times when the audio says otherwise; measure the phrase edge.
- Change a preset threshold or an `expect` value just to pass `CR-E3201` or `CR-E3301`.
- Add a key that is not in `cutwright schema edit`; stop and report it when a format needs one.
- Put a person's name, company, handle or private path in a story edit or a generic skill.
- Approve a station, decide a proposal or confirm a destructive action as an agent.
- Swap the preset's voice chain silently, skip stills after a browser crash, ship edit-local renderer code, or label an edit `final` before human sign-off.
- Print a secret value; name the variable and its `.env` file instead.

## Next

- Read `../cutwright-review/SKILL.md` to review the story draft and act on notes.
- Read `../cutwright-captions/SKILL.md` when captions, RTL or on-screen text need work.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-edit-reel/SKILL.md` for reels with takes and the picks gate.
- `../cutwright-spec/SKILL.md` for `edit.yaml` keys and `../cutwright-presets/SKILL.md` for preset and format changes.
