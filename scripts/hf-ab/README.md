# HyperFrames A/B benchmark (P0.05)

`run.sh` answers the P0.05 pin question with measurements instead of
guesses: does hyperframes `0.10.27` render the reel 02 stage on WSL Linux
headless, how fast and how much memory does it use, how does it handle a
sparse-keyframe base video, and do its frames match hyperframes `0.8.93`?

## Run it

```bash
bash scripts/hf-ab/run.sh | tee hf-ab-results.txt
```

The script prints a TSV of measurements at the end (also kept in the
scratch tree until cleanup). It needs `ffmpeg`/`ffprobe`, `npx`,
`/usr/bin/time`, and the Studio reel 02 stage at
the stage folder of the reel under test (outside the repo)
(read only; nothing in Studio is modified).

Useful overrides (environment):

| Variable                   | Default                                            | Meaning                                 |
| -------------------------- | -------------------------------------------------- | --------------------------------------- |
| `HF_AB_STAGE_SRC`          | Studio reel 02 `stage/`                            | Stage folder to copy                    |
| `HF_AB_SCRATCH`            | `/tmp/cutwright-hf-ab` (must stay under that path) | Scratch tree, deleted at exit           |
| `HF_AB_BASELINE`           | `0.8.93`                                           | Baseline hyperframes version            |
| `HF_AB_CANDIDATE`          | `0.10.27`                                          | Candidate version under test            |
| `HF_AB_FALLBACK_CANDIDATE` | `0.10.29`                                          | Tried if the candidate renders 0 frames |
| `HF_AB_FRAMES`             | `60`                                               | Frames rendered per job (2 s at 30 fps) |
| `HF_AB_COMPARE`            | Studio `compare_frames.py`                         | Exact frame comparison tool             |
| `HF_AB_KEEP=1`             | unset                                              | Keep the scratch tree for debugging     |

## What it does

1. Copies the stage into `/tmp/cutwright-hf-ab/work/stage-g30` and
   `stage-g150`, excluding every file over 5 MB and the
   `.transcode-cache/` directory (constitution C7).
2. Replaces `assets/base.mp4` in each copy with a 5 s synthetic
   1080x1920 @ 30 fps video (dark background, moving box) made with
   ffmpeg libx264: dense keyframes `-g 30` in one copy, sparse
   keyframes `-g 150` in the other. The moving box makes frame content
   time-dependent, so a wrong seek shows up in the numbers.
3. Trims the scratch composition from 65.10 s to 2 s by rewriting
   `data-duration` in the copy, and removes the `#person` alpha track
   from the copy. The real `person.webm` is 180 MB, so the 5 MB rule
   excludes it, and this ffmpeg build does not reliably write VP9 alpha.
   Both versions get the identical scratch input; the base video track
   is the seek behaviour under test (playbook section 6). Clips that
   run past the trimmed root duration produce
   `clip_ends_past_root_duration` warnings in `check` for both versions;
   that is a trim artefact, not a version difference.
4. For the baseline and the candidate: `hyperframes check`, then
   `render` to MP4 on both stages. Renders are CPU-only
   (`--no-browser-gpu` plus `PRODUCER_DISABLE_GPU=1`, so Chrome uses
   SwiftShader software rendering and there is no `--gpu` encoder),
   single worker, `--low-memory-mode`, and a hard `timeout`. The
   extracted-frame cache is redirected into the scratch tree
   (`--frames-cache-dir`) so per-run `/tmp` growth is measurable with
   `du` and cleanup removes it.
5. Compares frames three ways: Studio's `compare_frames.py` (exact
   decoded-pixel SHA-256 hashes per frame), ffmpeg PSNR for the
   cross-version pairs, and PSNR between the `-g 30` and `-g 150`
   outputs of the same version (the seek check).
6. Deletes `/tmp/cutwright-hf-ab` unless `HF_AB_KEEP=1`.

## How to read the output

- `RENDER` rows: exit code, HyperFrames' own render seconds, wall
  seconds and peak RSS (KB) from `/usr/bin/time -v`, decoded output
  frame count, and extracted-frame cache bytes for that run. RSS is
  the timed CLI process tree reported by GNU time; Chrome widens real
  memory use beyond a single process, so treat RSS as a lower bound and
  the one-worker low-memory settings as the actual machine guard.
- `CHECK` rows: exit code and the `Check passed/failed` line. A failed
  check on the trimmed synthetic stage needs the background caveat in
  the P0.05 review: hook text contrast is measured against the
  synthetic base, which is not the real dimmed wall.
- `COMPARE` rows: exit code from `compare_frames.py` (0 exact match,
  1 frames differ, 2 invalid comparison) plus its verdict line.
  Encoded MP4 exact hashes differ even between two renders of the same
  version (PNG-sequence capture is repeat-exact; the MP4 encode path
  is not), so an exact-hash failure is expected background noise for
  MP4. Use the PSNR rows and visual frame inspection to judge whether
  the difference is content or upstream capture and encoder change.
- `PSNR` rows: ffmpeg `psnr` summary (average/min/max in dB). Higher
  is closer; around 40 dB average with no layout errors in `check`
  means visually identical with sub-perceptual pixel rounding off.
- `TMP` row: `/tmp` free space before and after the whole run.

## Decision rule (P0.05)

Pin `0.10.27` if it renders on Linux headless and frames match, or
differ only by documented upstream changes (for example the Chrome
build and encoder defaults reported by `doctor` and the render logs);
otherwise pin `0.8.93`. The measured numbers and the ruling text live
in `plan/reviews/P005-hyperframes.md`.
