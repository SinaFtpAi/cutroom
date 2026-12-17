---
name: cutwright-reference
description: Use when studying a reference video's pacing or finding B-roll footage with rights: fetch a reference link into the workspace, measure cut timing, motion energy, audio onsets and label alignment, index rights-cleared B-roll folders, and search candidates with their licences and credits.
cutwright-version: '>=0.1.0'
---

# Cutwright reference and B-roll

Use this skill when a job needs measured pacing from a reference video or a rights-cleared B-roll candidate. Come back to the `cutwright` skill for core terms and the rest of the pack when the study or shortlist is done.

Reference study measures how another video is built; it never copies its footage, text, music or edit into a deliverable. B-roll work finds and records media whose rights are already cleared; an item without rights never enters an edit.

## What to read

| Read                                                                     | Use it for                                                                                                                               |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [references/pacing-study.md](references/pacing-study.md)                 | Fetching and measuring a reference, reading cuts, motion energy, audio onsets, labels and previews, and applying the numbers to an edit. |
| [references/broll-rights.md](references/broll-rights.md)                 | Rights sidecars, indexing, search scoring, trim windows, exclusion reasons, source records and credits in an edit.                       |
| `cutwright schema edit`                                                  | Exact `edit.yaml` keys for `sources` and `asset_sources` records.                                                                        |
| `formats/<creator>/<kind>/playbook.md`                                   | The format's taste rules for pacing, structure and the kind of B-roll it allows.                                                         |
| `../cutwright-edit-reel/SKILL.md` and `../cutwright-edit-story/SKILL.md` | Where study and B-roll fit in the full edit flow.                                                                                        |
| `../cutwright-sound/SKILL.md`                                            | Openverse music and SFX sourcing, credit lines and mix rules.                                                                            |
| `../cutwright-debug/SKILL.md` and `docs/findings/<code>.md`              | The exact fix for a finding code.                                                                                                        |

## Live commands

Reference commands need a real link or video file, and B-roll commands need a folder with rights sidecars, so run them in the target workspace. They change only the workspace `references/` folder or `.cutwright/broll-index.json`, never an edit.

- `cutwright reference fetch <url> [--name <stem>] [--max-height <pixels>]`
- `cutwright reference measure <file> [--labels <file>] [--crop x,y,w,h] [--scene-threshold <n>] [--onset-db <db>] [--window <seconds>] [--previews <dir>]`
- `cutwright broll index <folders>`
- `cutwright broll search "<query>" [--folder <dir>]... [--top <n>] [--duration <seconds>]`

Every command returns the one JSON envelope with `--json`; use `--workspace <dir>` to point at a workspace from another folder.

## Steps

1. Keep reference material outside every edit.
   - Run `cutwright reference fetch <url> [--name <stem>] [--max-height <pixels>]` from the workspace. It accepts only absolute http or https links, calls yt-dlp for one video (no playlist), and lands the video, metadata JSON and thumbnail in `references/`, never in an edit. It refuses to overwrite an existing file (`CR-E8004`).
   - A fetch needs yt-dlp on PATH; a missing tool or bad download is `CR-E2140` with the install hint. Choose `--name` as a safe file stem: letters, digits, dot, dash or underscore, starting with a letter or digit, at most 120 characters. `--max-height` is a positive whole number of pixels.
   - Reference media is for study only. Never put a fetched reference file into an edit's `sources`, a block, a render or a commit (constitution C7). Captions and structure notes are observations, not copied text.
   - Done when every reference file sits under the workspace `references/` folder and no edit points at it.

2. Measure the reference for pacing.
   - Run `cutwright reference measure <file> [--labels <file>] [--crop x,y,w,h] [--scene-threshold <n>] [--onset-db <db>] [--window <seconds>] [--previews <dir>]`. Read [references/pacing-study.md](references/pacing-study.md) for the report fields and defaults.
   - Use the cuts to compute shot lengths and the hook cadence, motion energy to see where the picture moves, and audio onsets to see where sound lands. Use `--previews <dir>` to write one preview still per cut for visual study, and `--crop x,y,w,h` to limit motion measurement to a region such as a face or product.
   - To compare manual timing notes against measured events, pass `--labels <file>`: a JSON list of objects with `label` and `time` (seconds) or `frame` (zero-based), and optional `kind` of `any`, `cut`, `visual` or `audio`. A single onset inside `--window` seconds matches; no onset or several onsets stay `inconclusive`.
   - Done when the report gives cut times, motion samples, audio onsets and label comparisons, and you can name the measured pacing facts you will use.

3. Turn study into edit decisions, not copied content.
   - Record what the measurements say: average and first-3-second shot length, where motion spikes, whether cuts land on audio onsets, and which moments hold. Set the edit's cuts, segment lengths, zoom changes and cue timing from those measured facts and the format playbook.
   - A reference is for feel only; keep real contrast and never reuse its footage, music, words, shape or creator identity (2026-11-15). If the study reveals a repeatable format taste rule, propose it through the format loop with evidence instead of writing it into a skill or edit.
   - Done when each pacing choice in the edit traces to a measured fact and the playbook, and no reference media or text entered an edit.

4. Index B-roll folders with their rights.
   - Put each media file in a workspace folder with a rights sidecar (`<media>.rights.json` or a folder `rights.json` keyed by file name). Run `cutwright broll index <folders>`; it scans read-only, keeps only media whose sidecar has `allowed: true` and a non-empty `license` that is not `unknown`, and saves the index to `.cutwright/broll-index.json` in the workspace.
   - The index also lists every excluded media file with its reason: missing or malformed rights record, unreadable record, rights not cleared, or a symlink or path outside the selected roots. A media file without cleared rights is never indexed and never becomes a candidate.
   - Done when the saved index reports the indexed and excluded counts and every excluded file's reason is understood.

5. Search B-roll and read the candidates.
   - Run `cutwright broll search "<query>" [--folder <dir>]... [--top <n>] [--duration <seconds>]`. With no `--folder` it searches the saved index; passing `--folder` searches those folders directly without writing media. `--top` is 1 to 20 and `--duration` is the wanted trim length in positive seconds.
   - Rank candidates by tag matches, filename stem and description, and read each candidate's `license`, `source`, `tags`, `description`, `matchedTerms`, `score`, `trimStart` and `trimEnd`. The trim window is clamped to the clip length; choose the real cut from watching the media, not from the score alone. The excluded list names every unlicensed file the search skipped.
   - Done when every candidate you plan to use has cleared rights and a chosen trim window you verified by eye.

6. Put a rights-cleared B-roll file into an edit with its record.
   - Use only a candidate with cleared rights. Place the file where the edit's media expects it, add a complete `asset_sources` record in `edit.yaml` with `kind: b-roll`, the `licence` and `source`/`author` values from the rights sidecar, and a `credit` line that matches the licence; `url` is optional only for own work. Keep the rights sidecar with the media until the final is done.
   - The `credits` node's asset-source check fails a missing or incomplete source record (`CR-E7006`) and a licence outside its allowed list (`CR-E7007`), and it builds the final `credits.txt` from those records. `cutwright qa` runs export QA only (`CR-E7001` to `CR-E7005`). Never fabricate a source, author, licence or credit line.
   - For a `media` variable in a block, the value is the media-store hash instead of a path; see `../cutwright-blocks/SKILL.md`. For music and SFX, use `cutwright-sound` and its Openverse commands instead.
   - Done when the edit uses only rights-cleared B-roll, every used asset has a complete source record and credit, `cutwright lint <edit> --json` and `cutwright qa <edit> --json` report no export QA errors, and the `credits` node check reports no `CR-E7006` or `CR-E7007` findings.

## Reference

- **Reference finder.** `cutwright reference fetch <url>` and `cutwright reference measure <file>` back onto the Python `reference` tool behind the bridge. Common findings: `CR-E2140` fetch failed (link, yt-dlp or download), `CR-E2141` measure failed (bad or unreadable video, malformed labels or ffmpeg), `CR-E8002` missing path (video or labels file; a missing video exits 2), `CR-E8004` file cannot be read or written.
- **B-roll finder.** `cutwright broll index <folders>` and `cutwright broll search "<query>"` back onto the Python `broll` tool. Common findings: `CR-E2150` index failed, `CR-E2151` search has no index or folder, `CR-E8002` missing folder or index, `CR-E8004` index cannot be written.
- **Rights sidecar.** `{ "license": "owned", "allowed": true, "source": "camera archive", "tags": ["typing"], "description": "Close-up of hands typing", "duration": 8.5 }`. Allowed media extensions are `.mp4`, `.mov`, `.mkv`, `.webm`, `.avi` and `.m4v`; duration comes from the sidecar or ffprobe.
- **Growth rule.** B-roll search is read-only; only a person or an explicit edit change adds a file to an edit. Repeatable format rules go to a format proposal, not a skill.

## Never

- Copy a reference video, its text, music, edit or creator identity into an edit, a block, a render or a commit.
- Add B-roll without a valid rights sidecar, fabricate a source record or credit line, or bypass `CR-E7006` or `CR-E7007`.
- Pass a symlink or folder that lets indexing or fetching escape the selected roots or workspace.
- Treat a search score as a picture review; watch the clip and choose the trim yourself.
- Run `yt-dlp`, `ffmpeg` or a network call through an unpinned path when a Cutwright command owns the job.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-edit-reel/SKILL.md` or `../cutwright-edit-story/SKILL.md` to apply the study to an edit.
- Read `../cutwright-review/SKILL.md` to judge the assembled result and check credits before delivery.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-spec/SKILL.md` for `sources` and `asset_sources`; `../cutwright-presets/SKILL.md` for format playbooks and preset values.
- `../cutwright-sound/SKILL.md` for music and SFX rights and credits; `../cutwright-blocks/SKILL.md` for block media variables and HyperFrames capability depth.
- `../cutwright-debug/SKILL.md` for finding fixes; `../cutwright-actions/SKILL.md` for server changes.
