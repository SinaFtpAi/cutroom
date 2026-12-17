Reviewed `integration..HEAD` at `5e0d34a` across P5.01, P5.02, and P5.11, including all 20 starter compositions and their tests.

### Blockers

1. **Concurrent block creation can delete a successful result.** Both `new` and `add` check whether the destination exists before writing into it. Two calls can pass that check, share a destination and temporary manifest, and let a failing call recursively remove the other call’s output. Some late `add` failures also leave a folder that blocks retry. Stage each operation in its own directory, publish the complete block with a no-clobber operation, and clean up only that call’s staging directory. [registry.ts:724](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/src/registry.ts:724), [registry.ts:972](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/src/registry.ts:972)

2. **HyperFrames seeks leave the Cutwright frame unchanged.** The runtime installs `window.seek(frame)`, but pinned HyperFrames drives registered timelines and dispatches `hf-seek` in seconds. A frame callback can pass the direct-call tests while its frame stays at the initial value during HyperFrames playback. Provide a bridge that converts seek time to an integer frame at the configured rate and verify forward, backward, and repeated seeks through HyperFrames. [runtime/src/index.ts:1486](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/runtime/src/index.ts:1486)

### Major findings

3. **Five numeric starters ignore HyperFrames variable overrides.** Bar chart, donut chart, poll card, progress bar, and stat counter take their numeric targets from `window.__CUTWRIGHT__.vars` at load. HyperFrames supplies per-mount values through scoped `getVariables()`, so a progress bar mounted with `percent: 25` still renders 70% on the standalone HyperFrames path. Read the scoped values and add a browser test with two mounts using different overrides. The VM harness currently injects the global that hides the mismatch. [progress-bar/index.html:168](/home/sina/projects/.worktrees/cutwright/lane-p5-c/blocks/starter/progress-bar/index.html:168), [starter-vm-harness.ts:203](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/test/starter-vm-harness.ts:203)

4. **Determinism lint misses render-time network and timers.** The Cutwright and pinned HyperFrames rules leave direct `fetch()` and `setTimeout()` calls unchecked. Cutwright also scans inert text for `Date` and `Math.random`. Analyze executable inline and referenced scripts, report network and timer use at the source line, and enforce offline rendering as a backstop. [manifest.ts:1143](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/src/manifest.ts:1143)

5. **Spring can diverge at a supported frame rate.** The integrator steps once per output frame. At 12 fps, the shipped `smooth` and `snappy` presets diverge and throw before they can return the exact-duration endpoint. The no-duration branch also allocates samples up to the requested frame for unsettled motion. Use a stable bounded solver and cover low frame rates, exact endpoints, and large frame indices. [runtime/src/index.ts:1068](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/runtime/src/index.ts:1068), [runtime/src/index.ts:1164](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/runtime/src/index.ts:1164)

6. **Block path checks permit symlink escapes.** Composition containment compares lexical paths, so an in-tree symlink can resolve outside the block. The write commands likewise follow symlinked group directories. Resolve and validate paths against the canonical roots before reading, invoking HyperFrames, or publishing a block. [registry.ts:413](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/src/registry.ts:413), [registry.ts:724](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/src/registry.ts:724)

7. **Variable lint rejects local CSS properties and accepts conflicting types.** A CSS property defined and consumed entirely within the composition is treated as a missing cue variable. Meanwhile, a manifest `number` and HyperFrames `string` with the same ID pass the declaration comparison. Distinguish local CSS properties from cue bindings and compare declared types and defaults at the corresponding manifest key. [manifest.ts:1042](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/src/manifest.ts:1042), [registry.ts:518](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/src/registry.ts:518)

8. **Golden tests miss current rendering and mixed-script regressions.** All 20 committed PNGs match the recorded hashes and dimensions. The test never renders the current HTML, so a CSS regression can pass with stale PNGs. Plain RTL bindings also leave embedded Latin runs unisolated. Add run-level isolation and compare fresh browser frames with the goldens using Persian and mixed-script overrides. [starter-blocks.test.ts:265](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/graphics/test/starter-blocks.test.ts:265), [question-card/index.html:84](/home/sina/projects/.worktrees/cutwright/lane-p5-c/blocks/starter/question-card/index.html:84)

9. **The HyperFrames subprocess has no memory cap.** Timeouts and output limits bound the parent’s capture buffers, while the child and its descendants can exceed the machine limit before timeout. Use Cutwright’s capped process runner with bounded stdout capture and preserve typed timeout and memory findings. [blocks.ts:400](/home/sina/projects/.worktrees/cutwright/lane-p5-c/packages/cli/src/commands/blocks.ts:400)

VERDICT: changes

## Result
done: Completed the static cross-family review. Browser and phase-gate results were outside the authorized run.

## Changes
- none

## Checks
- `git diff --check integration..HEAD` (scoped paths): PASS
- `sha256sum blocks/starter/*/golden.png`: PASS (20 of 20 matched their test pins)
- `file blocks/starter/*/golden.png`: PASS (20 of 20 were 1080 × 1920 PNGs)
- `pnpm -r test`, `hyperframes lint`, browser golden comparison, and `pnpm test:real`: not run (read-only inspection only)

## Open questions
- none
