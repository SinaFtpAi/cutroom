## Blocker

1. **Grade fails through the executor.** `packages/nodes/src/grade.ts:225` passes the shared work directory to Python, which moves `graded.mp4` there at `py/tools/grade/src/grade/cutwright_node.py:201`. The executor rejects outputs outside the node’s temporary directory at `packages/core/src/executor.ts:731`. Every successful encode through `executePlan` therefore fails publication and leaves an unmanaged file behind. Give the bridge an output directory inside `ctx.tmpDir` and add an executor test with the real Grade node.

## Major findings

1. **Compiled plans cannot call the implemented Grade node.** `packages/core/src/compile.ts:194` declares `timeline → timeline`, while `packages/nodes/src/grade.ts:186` requires `video → graded`. The planned registry raises `CR-E4401`, and substituting the real kind leaves its required input unwired. Compile a Grade node for each shot’s video and wire its graded output into the downstream plan. Verify the compiled ports against the real registry.
2. **Replacing a LUT in place reuses stale colour.** `packages/core/src/compile.ts:1019` puts only the LUT path in params, and `packages/core/src/executor.ts:827` keys cache lookup on params and wired asset hashes. Replacing or deleting the file at that path can silently return the previous grade. Validate and hash the LUT before lookup, and grade from the same bytes used to compute the hash.
3. **Optional socket names disappear from the cache key.** `packages/core/src/executor.ts:818` and `packages/core/src/graph.ts:1359` hash only the ordered values. Wiring the same asset to `foregroundMatte` or `backgroundMatte` yields the same key when either port can be omitted. Hash `(port name, content hash)` pairs in both paths. In `explainPlan`, detect newly wired ports from the plan even when their hashes are still unknown.
4. **Colour detection can mistake titles for camera metadata.** `py/tools/grade/src/grade/detect.py:99` searches every tag. A Rec.709 clip titled `Apple Log tutorial` takes the AgX path, while `Weekend vlog` triggers `CR-E3401`. Use recognized camera/profile fields and exact normalized values, and share that detection with the Check report.
5. **Encode and measurement can select different streams.** `py/tools/grade/src/grade/probe.py:150` probes `V:0`, excluding cover art, but `py/tools/grade/src/grade/pipeline.py:174` maps `v:0`, which can select it. The same encode silently drops all audio tracks after the first at `pipeline.py:183`. Carry the probed picture stream index through encode and measurement, and map each audio stream with its own copy or AAC decision.
6. **The default skin check fails on valid short clips.** `py/tools/grade/src/grade/skin.py:69` samples percentages of container duration, and `py/tools/grade/src/grade/measure.py:124` seeks forward to a frame at or after each sample. A one-frame clip has no second frame to seek to. A longer audio track can also push samples beyond the picture. Choose actual frame timestamps from the graded video stream and use those timestamps for both video and matte.
7. **Check can leave a partial result when scope filenames collide.** `py/tools/grade/src/grade/check_operation.py:215` uses timestamps rounded to milliseconds as filenames. Two valid requests for the same timestamp enqueue the same files twice. The second move at line 247 fails after the first pair is published. Include the sample index in filenames and publish the report and stills as one staged result.
8. **The real-footage tests bypass C9 guards.** `packages/nodes/test/grade.real.test.ts:116` launches uncapped FFmpeg processes, and line 225 calls Grade directly, bypassing the executor’s heavy lock. Run fixture preparation and diagnostics through the capped media runner and run Grade through the executor with real locks.

## Result

done: Completed the read-only P4.05 code review and found one blocker and eight major issues.

## Changes

- none

## Checks

- `git diff --check origin/integration...HEAD`: PASS
- `git diff --check origin/integration..HEAD`: FAIL (trailing blank line at `py/tools/matte/src/matte/video.py:137`, outside P4.05)
- Lane and `@real` tests: not run (dispatch allowed file reads and read-only Git only)

## Open questions

- none

VERDICT: changes
