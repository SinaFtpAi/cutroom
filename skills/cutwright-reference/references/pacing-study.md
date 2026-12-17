# Reference study and pacing

Back to [the reference skill](../SKILL.md).

Use this page when a reference video needs measured pacing facts: how long its shots last, where its picture moves, where its sound lands and whether manual timing labels line up with detected events. Reference material lives under the workspace `references/` folder and never inside an edit.

## Fetch one reference

Run `cutwright reference fetch <url> [--name <stem>] [--max-height <pixels>]` from the workspace (or pass `--workspace <dir>`).

- The link must be an absolute `http://` or `https://` link. The Python tool runs yt-dlp for one video only, passes `--no-playlist`, and writes the video, metadata JSON and thumbnail (when available) into `references/`.
- `--name` sets the file stem. It must start with a letter or digit and use only letters, digits, dot, dash or underscore, at most 120 characters. Without `--name`, the tool derives a safe stem from the link.
- `--max-height` caps the downloaded video height in pixels as a positive whole number. The tool defaults to 1080 when no value is given. A smaller proxy is enough for pacing study and keeps disk use down.
- The command refuses to overwrite any existing landed file (`CR-E8004`) and never writes into an edit. A missing yt-dlp, unreachable link or download failure is `CR-E2140`; its hint names the tool install.
- The result lists `url`, `name`, the landed `file`, `metadata` and `thumbnail` paths under `references/`. Keep these out of git hooks, renders and edits; footage and media never commit (constitution C7).

## Measure a reference

Run `cutwright reference measure <file> [--labels <file>] [--crop x,y,w,h] [--scene-threshold <n>] [--onset-db <db>] [--window <seconds>] [--previews <dir>]`.

| Flag                 | Default    | Meaning                                                                       |
| -------------------- | ---------- | ----------------------------------------------------------------------------- |
| `--labels <file>`    | none       | JSON list of manual timing labels to compare with measured events.            |
| `--crop x,y,w,h`     | full frame | Whole-number crop region for motion measurement, width and height at least 1. |
| `--scene-threshold`  | `0.3`      | Scene-change score from 0 to 1; lower detects more cuts.                      |
| `--onset-db`         | `-40`      | Audio onset threshold in decibels relative to the peak.                       |
| `--window <seconds>` | `0.06`     | Label match tolerance in seconds around the expected time.                    |
| `--previews <dir>`   | none       | Write one preview still per detected cut into this folder.                    |

The report contains:

- `video`: `width`, `height`, `fps`, `duration` and `hasAudio`.
- `cuts`: one entry per detected shot cut with zero-based `frame` and `time` in seconds.
- `motionEnergy`: per-frame mean luma difference inside the analyzed region, with `frame`, `time` and `energy`.
- `audioOnsets`: detected audio events with `frame`, `time` and `rmsDb` at the onset frame. Onsets have a short cooldown so one loud frame cannot fire twice.
- `labels`: one comparison per manual label, with `label`, `expectedTime`, `expectedFrame`, `status` (`matched` or `inconclusive`), `observedTime`, `observedFrame`, `errorFrames` and a `note`.
- `previews`: the preview still file names written when `--previews` was passed.

A missing video or labels path is `CR-E8002` (a missing video exits 2). A bad or unreadable video, malformed labels or failed ffmpeg run is `CR-E2141`. If ffmpeg is missing, run `cutwright doctor --json` for the exact fix.

## Labels shape

`--labels` takes a JSON list of objects. Each object needs a `label` string and either `time` (positive finite seconds) or `frame` (zero-based whole number inside the decoded frame count); `expected_time` and `expected_frame` are accepted aliases. An optional `kind` chooses which measured events can match:

| `kind`   | Matches                         |
| -------- | ------------------------------- |
| `any`    | Cuts and audio onsets (default) |
| `cut`    | Detected shot cuts only         |
| `visual` | Detected shot cuts only         |
| `audio`  | Audio onsets only               |

Each label matches only when exactly one candidate onset lies within `--window` seconds. Zero candidates or several candidates inside the window produce `inconclusive` with the reason, so a wide window never silently claims the wrong event. Use labels for manual observations such as the hook turn, a logo reveal or a beat drop, then read `errorFrames` to see the offset.

Example labels file:

```json
[
  { "label": "hook turn", "time": 1.4, "kind": "cut" },
  { "label": "first hit", "frame": 18, "kind": "audio" }
]
```

## Reading the measurements

- **Shot lengths.** Sort `cuts` by frame and take differences from frame 0 and from the last cut to the end. Read the first 3 seconds separately for hook cadence; compare average and longest shot with the edit's format playbook. Set segment in and out points and shot changes from the measured rhythm, not from a copied cut list.
- **Motion energy.** A spike marks a big visual change, a sustained high band marks busy movement, and a low band marks holds or static moments. Use `--crop` to study the subject region only. Judge where to add a cue, a punch-in or a hold from what moves, and apply the motion craft in `../cutwright-graphics/SKILL.md` instead of copying motion.
- **Audio onsets.** Compare onset frames with cut frames and picture changes. An onset on a cut suggests a sound-led rhythm; an onset before a cut is a pre-lap or anticipatory hit. Use the timing idea with licensed or owned sound from `../cutwright-sound/SKILL.md`, never the reference's audio.
- **Previews.** Write preview stills per cut with `--previews` into a scratch folder, look at framing, density, text amount and subject placement, then remove scratch stills before reporting done. Never commit preview media.
- **Study discipline.** Record the measurements and the decisions they justify in plain words. A reference is for feel only; keep real contrast and never reuse its footage, music, words, shape or creator identity (2026-11-15). If a reference shows a repeatable taste rule, propose a format change with evidence on a server or edit the format files in a standalone workspace, per `../cutwright-presets/SKILL.md`.

## Safety and cleanup

Reference fetch and measure call yt-dlp and ffmpeg behind the Python bridge with the bridge's staging folder. They do not run heavy or GPU locks; a long reference download or full-frame measure should still follow the shared-machine habits in `plan/runbook.md`. Stop any fetch you started, remove scratch previews and study files you created in temporary folders, and keep only the workspace `references/` record you intend to keep. Never print or paste a secret, cookie or authenticated link token.
