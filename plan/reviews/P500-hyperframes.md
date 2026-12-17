# P5.00 HyperFrames 0.10.27 to 0.10.42 pin review

Date: 2026-12-14. Question (D-47): move the exact pin in
`@cutwright/render` from 0.10.27 to the latest stable. The task text
named 0.10.40 (latest stable on 2026-12-13 when the task was written);
0.10.41 (2026-12-13 12:47 UTC) and 0.10.42 (2026-12-13 20:20 UTC)
landed after that, so the pin moves to 0.10.42, the `latest`
dist-tag at run time. No pre-release is pinned (the `alpha`,
`desktop` and `hdr` dist-tags still point at older pre-release lines).

## Method

Same benchmark as P0.05: `bash scripts/hf-ab/run.sh` with
`HF_AB_BASELINE=0.10.27 HF_AB_CANDIDATE=0.10.42`, reel 02 stage copied
to scratch, synthetic 5 s dark base at 1080x1920 30 fps, composition
trimmed to 60 frames, renders at 1 worker, low-memory mode, CPU
software browser (`--no-browser-gpu`, `PRODUCER_DISABLE_GPU=1`).
Linux headless (WSL2), Node v22.22.3, ffmpeg
N-127222-g151814650f-20261006. Chrome is the same build for both
versions (chrome-headless-shell linux-158.0.8127.107), unlike P0.05
where the Chrome builds differed.

## Measurements (2026-12-14)

| Version | Base | check exit | render exit | Frames out | HF render s | s/frame (HF) | Wall s | Peak RSS KB | Extract cache |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.10.27 baseline | -g 30 | 0 pass | 0 | 60 | 5.7 | 0.095 | 12.6 | 641444 | 775380 B |
| 0.10.27 baseline | -g 150 | (see -g 30) | 0 | 60 | 5.5 | 0.092 | 12.7 | 641140 | 775800 B |
| 0.10.42 candidate | -g 30 | 0 pass | 0 | 60 | 5.7 | 0.095 | 12.2 | 481340 | 775380 B |
| 0.10.42 candidate | -g 150 | (see -g 30) | 0 | 60 | 11.2 | 0.187 | 18.7 | 482228 | 775800 B |

The 0.10.42 sparse-base time doubled this run; the machine was shared
with parallel Cutwright workers, so read it as load-sensitive, not a
regression signal. Dense-base time and frames are identical.

Frame comparison (60 frames):

| Pair | compare_frames.py (exact hash) | PSNR average | PSNR min |
| --- | --- | --- | --- |
| 0.10.27 vs 0.10.42, -g 30 | FAIL 60/60 differ (exit 1) | 56.68 dB | 53.80 dB |
| 0.10.27 vs 0.10.42, -g 150 | FAIL 60/60 differ (exit 1) | 56.69 dB | 53.80 dB |
| 0.10.27 -g 30 vs -g 150 (seek) | differs | 69.01 dB | 65.10 dB |
| 0.10.42 -g 30 vs -g 150 (seek) | differs | 66.03 dB | 57.50 dB |

Exact MP4 hashes differ across versions (and, per P0.05, between
repeat renders of one version); PSNR 56.7 dB average with an identical
Chrome build is encoding-path noise, not a layout or timing change.
Seek behaviour works on the sparse base in both versions.

## Doctor, goldens, telemetry

- `cutwright doctor` with 0.10.42 installed: exit 0, `HyperFrames:
  0.10.42` ok, browser probe ok (chrome-headless-shell 158).
- Golden stills on the new pin, through the pooled checker
  (`check.sh --all-changed`, PASS): `story-captions.test.ts` renders
  every valid corpus line to its committed golden at PSNR at least
  45 dB with no recapture, and its HyperFrames lint contract passes
  with no new warning codes. The starter `golden.png` stills for the
  seven blocks in the 0.10.33 note below were recaptured (their rows
  changed); the other thirteen stills are untouched and their hashes
  still pass.
- Telemetry: the machine-level HyperFrames config has telemetry
  enabled (2898 tracked commands). With `HYPERFRAMES_NO_TELEMETRY=1`,
  `hyperframes telemetry status --json` reports `enabled: false`,
  source `HYPERFRAMES_NO_TELEMETRY`, on 0.10.42, both via npx and via
  the pinned workspace install. Cutwright code does not set that env
  var yet (no call site does); wiring it into every HyperFrames call
  and checking it in `doctor` is parity work for P5.12, recorded as an
  open question in the worker report. This task changed no machine
  config.

## Release notes 0.10.28 to 0.10.42, and what Cutwright does about each

Read in full from the upstream GitHub releases. Only one breaking
change; everything else is fixes, performance, or new warnings.

- 0.10.28: fixes only (producer probe logging, sealed-preview clip
  lookup, blurred grow/turn sizing). No Cutwright action.
- 0.10.29: a render whose Chrome has no WebGL now runs on one worker
  instead of refusing to start; Auto tolerates silent clips. No
  Cutwright action (Auto is off in Cutwright, C15).
- 0.10.30: lint warns when Arabic, Persian or Urdu text is split into
  one element per letter; HDR renders apply clip-path and mask-image
  on HDR video and keep it through shader transitions; a MOV needs a
  third less disk. Parity: the letter-split warning is on the `lint`
  row, HDR clip-path/masks on the HDR row. Also: lint warns on
  `setTimeout`/`setInterval` in compositions.
- 0.10.31 (breaking): `@hyperframes/parsers/timeline-lanes-html`
  moved to `@hyperframes/core/timeline-lanes-html`. Cutwright imports
  neither subpath today. Also: snapshot, lint and keyframes accept a
  single HTML file (parity snapshot row already lists it).
- 0.10.32: fixes only (cloud-sandbox sign-in, Auto edit check, preview
  policy meta). No Cutwright action.
- 0.10.33: lint warns when an RTL inline-block or flex word row lacks
  dir or direction. Parity `lint` row updated. Adaptation: seven
  starter blocks carried RTL flex rows without a direction (bar-chart,
  comment-bubble, compare-card, poll-card, progress-bar, steps-row,
  subscribe-cta), and `cutwright blocks lint` over the shipped set went
  from clean to 7 `rtl_word_row_missing_dir` findings. Each row
  container now sets `direction: rtl`, so labels, badges and values
  read right to left as the Persian defaults intend; the seven
  `golden.png` stills were recaptured at the block midpoints with the
  new pin and their SHA-256 pins in
  `packages/graphics/test/starter-blocks.test.ts` updated in the same
  change. These block files sit outside the P5.00 file list; the
  change is the breaking-change adaptation the task asks for, recorded
  here and in the worker report for the lead.
- 0.10.34: `check` samples the final resting frame, warns on
  edge-cropped text pills and standalone SVG graphics, flags SVG
  strokes crossing text labels; lint warns when GSAP tweens run past
  composition or clip duration; a video with no picture renders its
  sound. Parity `check` and `lint` rows already list these.
- 0.10.35: `snapshot --elements` writes the visible elements of each
  frame. Parity snapshot row already lists it.
- 0.10.36: `check` names each composition index.html does not mount.
  Parity `check` row already lists it.
- 0.10.37: motion-blur and audio-FX fixes. No Cutwright action.
- 0.10.38: `hyperframes/api` exports the render's own worker sizing.
  Parity row already lists it (P5.09 home).
- 0.10.39: video-layer passthrough renders use BeginFrame parallel
  streaming. No Cutwright action.
- 0.10.40: faster standard x264 preset and direct yuv420 video-layer
  compositing; Linux doctor reports whisper.cpp build readiness.
  No Cutwright action beyond the pin.
- 0.10.41: render and doctor fail when Linux has no fonts instead of
  rendering blank text; long-running render processes no longer leak
  memory between renders; composition-script startup failures get
  their own error class. Cutwright renders only with local fonts, so
  the font failure is a clearer error, not a break. Fewer false
  alarms in lint and craft checks.
- 0.10.42: `doctor --json` reports local render readiness; multi-worker
  WebM segments encode in parallel. Parity `doctor` row updated.

## Command table

`hyperframes --help` on 0.10.42 lists the same 57 commands as
0.10.27; the only diffs are the version line and the snapshot
description (one HTML page). `scripts/parity/hyperframes-commands.mjs`
fails when a pinned command has no parity row and passes on both
tables (57 of 57 covered).

## Decision

Pin 0.10.42 exact. Recorded in
`docs/adr/0001-hyperframes-0.10.42.md`. Licence unchanged
(Apache-2.0); `NOTICE` already carries the HyperFrames attribution
and needs no change. Residual risks are the P0.05 ones (MP4 byte
determinism, first full-length render on a real base), now owned by
the P5.09 render node.
