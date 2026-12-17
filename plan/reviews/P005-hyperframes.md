# P0.05 HyperFrames pin decision

Date: 2026-12-10. Question: pin hyperframes `0.10.27` or `0.8.93` in
`@cutwright/render`? Rule (P0.md): `0.10.27` if it renders on Linux headless
and frames match or differ only by documented upstream changes; else
`0.8.93`. Decision D-08 prefers `0.10.27` when P0.05 proves it renders our
compositions.

## Method

Reproducible benchmark: `bash scripts/hf-ab/run.sh` (see
`scripts/hf-ab/README.md`). It copies the reel 02 stage (Studio, read-only)
to `/tmp/cutwright-hf-ab` excluding media over 5 MB, substitutes a 5 s
synthetic 1080x1920 @ 30 fps dark base with a moving box (`-g 30` dense
keyframes and `-g 150` sparse keyframes), trims the composition to 60
frames (2 s), drops the 180 MB person alpha track from the copy (excluded
by the 5 MB rule; both versions get identical input), then runs `check`
and `render` per version with CPU software browser (`--no-browser-gpu`,
`PRODUCER_DISABLE_GPU=1`), 1 worker, low-memory mode and timeouts. Frame
comparison uses Studio `compare_frames.py` plus ffmpeg PSNR. Machine:
WSL2 Linux x86_64, Node v22.22.3, pnpm 12.28.0, ffmpeg
N-127222-g151814650f-20261006. npm check first: `0.10.27` exists
(published 2026-12-09); latest `latest` dist-tag is `0.10.29`, also tested
in supplementary runs below.

## Measurements (script run, 2026-12-10)

Primary table from the kept script run; a second identical run gave the
same picture (cross-version PSNR average 43.6 dB there, range noted).

| Version | Base | check exit | render exit | Frames out | HF render s | s/frame (HF) | Wall s (incl. npx) | Peak RSS KB (time -v) | Extract cache |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.8.93 baseline | -g 30 | 0 pass | 0 | 60 | 4.5 | 0.075 | 10.2 | 763944 | 775200 B |
| 0.8.93 baseline | -g 150 | (see -g 30) | 0 | 60 | 4.8 | 0.080 | 10.2 | 764116 | 775680 B |
| 0.10.27 candidate | -g 30 | 0 pass | 0 | 60 | 5.4 | 0.090 | 11.7 | 641988 | 775380 B |
| 0.10.27 candidate | -g 150 | (see -g 30) | 0 | 60 | 5.4 | 0.090 | 11.7 | 641332 | 775800 B |

- Renders on WSL Linux headless: yes for both versions, both GOPs.
- `/tmp` growth for the whole script run: about 9.3 MB free-space delta;
  per-render extracted-frame cache about 0.78 MB (redirected into the
  scratch tree and deleted with it). The playbook's roughly 10 GB cache
  growth was for full-length Windows renders, not this capped run.
- RSS is the GNU time maximum RSS of the timed CLI process. Chrome
  workers add real memory on top, so read RSS as a lower bound; the
  actual machine guard is 1 worker + low-memory mode + timeout.

Frame comparison (60 frames):

| Pair | compare_frames.py (exact hash) | PSNR average | PSNR min |
| --- | --- | --- | --- |
| 0.8.93 vs 0.10.27, -g 30 | FAIL 60/60 differ (exit 1) | 45.14 dB | 40.47 dB |
| 0.8.93 vs 0.10.27, -g 150 | FAIL 60/60 differ (exit 1) | 44.71 dB | 40.22 dB |
| 0.8.93 -g 30 vs -g 150 (seek) | differs | 48.54 dB | 37.19 dB |
| 0.10.27 -g 30 vs -g 150 (seek) | differs | 69.01 dB | 65.10 dB |

## Why exact hashes differ, and why that is upstream noise

Supplementary prototype runs (testsrc2 base, same trimmed stage):

- Same version (0.8.93), same input, MP4 rendered twice: exact hash FAIL
  60/60, PSNR average 45.93 dB. Encoded MP4 is not repeat-exact even
  within one version.
- Same version PNG-sequence capture rendered twice: 60/60 files identical
  hashes. Capture is deterministic; the MP4 encode path is not.
- Cross-version PNG capture: 0/60 identical; mean absolute channel
  difference 1.08 to 1.38 (of 255), 44 to 57 percent of channel bytes
  exact. Small rounding and anti-aliasing differences at text edges.
- Forcing the same `--crf 16` on both versions did not make MP4 frames
  exact (PSNR average 39.80 dB on the testsrc2 base), so the difference
  is not just an encoder quality setting.
- Visual inspection of frame 0 and frame 30 from both versions: identical
  layout, text, timing and colours. No missing or extra elements.

Documented upstream changes behind the pixel differences, from the tools'
own output in the script run: Chrome build differs (`doctor` reports
chrome-headless-shell linux-152.0.7977.30 for 0.8.93 and
linux-158.0.8127.107 for 0.10.27), and the default MP4 quality mapping
differs (0.8.93 logs quality `standard`; 0.10.27 logs `looks (CRF 16)`).
0.10.27 also adds `--start`/`--end` render ranges, which 0.8.93 lacks.
Formats are identical (H.264, 1080x1920, yuv420p, BT.709, 30 fps, 60
frames; `compare_frames.py` reported no format or PTS differences, only
pixel hashes).

## Check results and the synthetic-background caveat

- Script run (dark synthetic base): both versions `check` exit 0. Trim
  warnings only: 0.8.93 reports 8 `clip_ends_past_root_duration` warnings;
  0.10.27 reports those plus new-rule warnings (11 lint, 3 layout). Zero
  errors in both.
- Real stage, untrimmed (supplementary, full Studio copy with real
  footage): both versions `check` exit 0 and contrast 8/8 pass.
  0.8.93: 0 warnings, 19 info. 0.10.27: 13 warnings (new safe-zone,
  timeline-density and layout rules), 0 errors.
- Caveat found during prototyping: with a saturated testsrc2 base,
  0.10.27 `check` failed with 2 contrast errors (cream hook text on
  bright stripes: 2.75:1 and 1.68:1 against a 3:1 need) while 0.8.93
  reported 0/0 text checks. On the real base both pass 8/8, so this is a
  synthetic-background artefact of the stricter 0.10.27 contrast sampling,
  not a regression on real footage. Latest `0.10.29` behaves the same as
  `0.10.27` in the prototype (render exit 0, cross-version PSNR identical
  to 0.10.27 against 0.8.93).

## Seek behaviour (sparse vs dense keyframes)

Both versions render the `-g 150` base on Linux in the same time as
`-g 30` (extraction inside the render, exit 0, 60 frames). The Windows
playbook failure (`VIDEO_SOURCE_UNRENDERABLE`, about 15 s per seek) did
not reproduce here for a 5 s base trimmed to 2 s. Same-version
`-g 30` vs `-g 150` PSNR stays high (table above; 0.10.27 is closer at
69.01 dB average). Keep the playbook `-g 30` guidance for real bases
until a full-length sparse-base render is measured; this benchmark does
not retire that lesson.

## Decision

Pin **`0.10.27` exact** (no `^`) as the `hyperframes` devDependency of
`@cutwright/render`:

- `packages/render/package.json`: `"hyperframes": "0.10.27"`.
- `pnpm install` updated `pnpm-lock.yaml` (integrity
  `sha512-ArTgJfkh3KHV/ixqVliyTppMAP3UUWqdVEPwqhiaquYaTbL9h128MeCqc9gln4rgPWgonamgTVBkD4lfNL+Gzw==`).
  pnpm also auto-added `minimumReleaseAgeExclude: hyperframes@0.10.27`
  to `pnpm-workspace.yaml` under its supply-chain policy (the version was
  published 2026-12-09); that line is part of this pin and is committed
  with it.
- Licence: `pnpm licenses list --json` in `packages/render` reports
  hyperframes 0.10.27 as Apache-2.0 (allowed by constitution C6). The
  repo `NOTICE` already carries the HyperFrames Apache-2.0 attribution
  and is kept unchanged.

Rationale against the rule: 0.10.27 renders cleanly on WSL Linux headless
(check exit 0 on the real stage and on the script's dark-base stage,
render exit 0 everywhere), frames match visually with only small pixel
differences traced to documented upstream changes (Chrome build,
default encoder quality), seek behaviour is at least as good as 0.8.93,
and cost is unchanged (one worker, about 0.09 s per frame HF time, lower
CLI RSS). Exact MP4 hash equality is unattainable even baseline against
itself, so it cannot be the deciding gate; PSNR plus visual identity
plus zero check/layout errors is the meaningful match evidence.

Recorded risks for later tasks:

- A full-length 65 s render was not run (scope was capped frames); only
  `check` sampled the full real timeline. First full render in Cutwright
  should watch time, RSS and cache growth on a real base.
- MP4 byte determinism is not provided by either version (repeat
  renders differ). Constitution C3 needs the render node to pin capture
  settings and decide its determinism contract (PNG-sequence capture is
  repeat-exact in 0.8.93 prototype; verify the same for 0.10.27 when the
  render node lands).
- 0.10.27 `check` is stricter (more warnings, real contrast sampling).
  Stages that pass 0.8.93 may need attention under 0.10.27 rules; that
  is upstream tightening, recorded here so it is not rediscovered as a
  bug.

## Proposed ruling text for plan/decisions.md (root appends)

```text
- R-02 (2026-12-10, root on P0.05 evidence): Pin hyperframes 0.10.27 exact in @cutwright/render (devDependency, Apache-2.0, NOTICE kept) — it renders reel 02 compositions on WSL Linux headless (check 0 errors on the real stage, render exit 0), frames are visually identical to 0.8.93 (PSNR avg 45.1 dB; exact MP4 hashes differ even between repeat renders of one version, PNG capture is repeat-exact), sparse-keyframe seeks work, and the pixel differences trace to documented upstream changes (Chrome 158 vs 152, default quality looks/CRF16 vs standard) — cost if wrong: a later pin bump (0.10.29 already verified same behaviour) or a render-node determinism workaround for MP4 encodes.
```
