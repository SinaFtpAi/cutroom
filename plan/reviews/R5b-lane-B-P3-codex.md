Codex reviewed Lane B’s P3.01, P3.02, P3.07, and P3.08 changes through `20393e1`. The findings concern landed code. The lane ledger records root-verified CI passes for all four tasks. This review was static. [Lane B ledger](/home/sina/projects/.worktrees/cutwright/lane-p3-b/plan/ledger/B.md:67)

### Blockers

1. **Cut-plan can reuse stale edges after source footage changes (C3).** A segment’s `sourcePath` overrides the wired video, but the cache key sees only the path string and the wired asset’s hash. Replace a second source at the same path and the executor can return the old cut report without measuring the new audio or checking `expect`. Key every measured source by content, and reject sources whose content is absent from the key. [cut-plan.ts:846](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/cut-plan.ts:846) · [executor.ts:811](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/core/src/executor.ts:811)
2. **Overlay can decode two 4K inputs under a one-decoder declaration (C9).** The node loops the original card at the video frame rate, including when both the base and card are 4K. Decode and resize the card in a separate capped step, then loop the prepared image, or reject the two-4K combination before spawning. [overlay.ts:609](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/overlay.ts:609) · [overlay.ts:740](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/overlay.ts:740) · [FFmpeg image demuxer](https://raw.githubusercontent.com/FFmpeg/FFmpeg/n8.0/libavformat/img2dec.c#L396)

### Major

3. **Cut timing quantizes the settings before applying the edge rule.** At 25 fps, an onset at 1.60 s with a 0.10 s handle lands at frame 38. P3.01’s subtract-then-floor rule gives frame 37. At 30 fps the same conversion changes the 0.12 s silence minimum to about 0.133 s. Pass the preset duration unchanged to `silencedetect` and apply handles before the final floor or ceil. [compile.ts:1233](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/core/src/compile.ts:1233) · [cut-plan.ts:591](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/cut-plan.ts:591) · [cut-plan.ts:936](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/cut-plan.ts:936)
4. **Cut-plan can expand a segment to speech outside its search window.** With zero skips, a 4–6 s segment inside a continuous 1–9 s speech span takes its edges from 1 s and 9 s before adding handles. Adjacent segments in that speech span can therefore repeat the same footage. Intersect speech with each search window before applying handles, while preserving the stricter onset and offset checks for explicit skips. [cut-plan.ts:552](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/cut-plan.ts:552)
5. **Punch loses frame identity at a one-frame shot.** Each shot starts at PTS zero, but FFmpeg’s video-only `concat` advances by zero for a branch containing one frame. The next shot then starts at the same timestamp, so the encode can drop a frame or fail its frame-count check. Stamp timestamps from the joined frame index before enforcing CFR, and test a one-frame shot with distinct source frames. [punch.ts:521](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/punch.ts:521) · [punch.ts:698](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/punch.ts:698) · [FFmpeg concat filter](https://raw.githubusercontent.com/FFmpeg/FFmpeg/n8.0/libavfilter/avf_concat.c#L163)
6. **Punch stretches sources whose aspect ratio differs from the output.** The crop preserves the source’s proportions, then the fixed-size scale and `setsar=1` make that stretch visible. A landscape source delivered as a portrait story produces distorted faces. Compute an output-aspect crop around the chosen anchor before scaling, accounting for source SAR. [punch.ts:382](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/punch.ts:382) · [punch.ts:529](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/punch.ts:529)
7. **The story limiter shifts audio against the copied picture.** The base preset enables the limiter, but the filter leaves lookahead compensation off. This delays the audio by about 5 ms with the default attack and drops the buffered tail at EOF. Enable `latency=1` in both passes and verify sample alignment around a cut. [story.yaml:123](/home/sina/projects/.worktrees/cutwright/lane-p3-b/presets/base/story.yaml:123) · [audio-chain.ts:674](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/audio-chain.ts:674) · [FFmpeg limiter](https://raw.githubusercontent.com/FFmpeg/FFmpeg/n8.0/libavfilter/af_alimiter.c#L74)
8. **A valid path containing `{` breaks loudness mastering (C4).** The parser starts at the first brace in all stderr. An input path such as `/edits/{draft}/overlay.mp4` appears before the loudnorm JSON, so a successful FFmpeg measurement is rejected as invalid JSON. Extract the object anchored to the loudnorm report header. [audio.ts:573](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/media/src/filters/audio.ts:573)
9. **Libass can silently substitute fonts and reuse a stale burn (C3, C8).** Any entry with a font extension passes the check, even if it cannot supply the ASS family. Font changes at the same directory path leave the cache key unchanged. Verify the actual font face and include the resolved font files’ content hashes in the encode key. [encode-final.ts:332](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/encode-final.ts:332) · [encode-final.ts:460](/home/sina/projects/.worktrees/cutwright/lane-p3-b/packages/nodes/src/encode-final.ts:460)

VERDICT: changes

## Result
done: Completed the read-only review and found two blockers and seven major issues.

## Changes
- none

## Checks
- `git diff --check` on each of the four Lane B task merges: PASS
- `git diff --check origin/integration..HEAD`: FAIL (blank line at EOF in `py/tools/matte/src/matte/video.py:137`, outside the requested review scope)
- `pnpm -r test`, `bash scripts/ci.sh`, and `pnpm test:real`: not run (review limited to read-only inspection)

## Open questions
- none
