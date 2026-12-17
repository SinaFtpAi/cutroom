**Cutwright R5b · Phase P2 · Codex Sol medium · 2026-12-11**

Reviewed `phase-1..phase-2` (`c390833..336d029`) against the constitution, quality checklist, P2 gate report, and executor contracts. Findings are from static inspection.

1. **[blocker]** The four Python-backed nodes publish into the shared work directory before the executor validates their outputs. A successful tool run therefore fails with “outside its temporary directory” and can leave a stray output behind. Give each tool a staging directory inside `ctx.tmpDir` and test all four through the executor. [transcribe.ts:120](/home/sina/projects/.worktrees/cutwright/integration/packages/nodes/src/transcribe.ts:120), [align.ts:129](/home/sina/projects/.worktrees/cutwright/integration/packages/nodes/src/align.ts:129), [voice-clean.ts:224](/home/sina/projects/.worktrees/cutwright/integration/packages/nodes/src/voice-clean.ts:224), [voice-enhance.ts:86](/home/sina/projects/.worktrees/cutwright/integration/packages/nodes/src/voice-enhance.ts:86), [executor.ts:716](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:716)

2. **[major]** Python takes an OS `flock` on the shared GPU lock, while the executor treats the file as a JSON ownership record and can unlink it as stale. A running Python tool can retain the lock on the old inode while a second GPU job starts. Use one `flock` protocol on a persistent inode, with one owner per invocation, and test contention across Python and TypeScript. [gpu.py:28](/home/sina/projects/.worktrees/cutwright/integration/py/cutwright_py/src/cutwright_py/gpu.py:28), [locks.ts:484](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/locks.ts:484)

3. **[major]** Bridge timeout and abort signal only the immediate child. A Python or FFmpeg descendant behind `uv` can survive the escalation and keep the stdio pipes open, leaving the runner waiting past its deadline. Terminate the entire scope or process group and test cancellation with a descendant that ignores SIGTERM. [bridge/spawn.ts:350](/home/sina/projects/.worktrees/cutwright/integration/packages/bridge/src/spawn.ts:350)

4. **[major]** Media runs can silently lose a requested memory cap. When both cap probes fail, the runner starts bare FFmpeg, so ingest, proxy, and frame decoding can run uncapped. Reject a capped run before spawning when neither mechanism works, and require a cap for the public encode path. [media/spawn.ts:712](/home/sina/projects/.worktrees/cutwright/integration/packages/media/src/spawn.ts:712), [frames.ts:879](/home/sina/projects/.worktrees/cutwright/integration/packages/media/src/frames.ts:879), [encode.ts:506](/home/sina/projects/.worktrees/cutwright/integration/packages/media/src/encode.ts:506)

5. **[major]** Multipart ingest reads files from `params.parts`, but the cache key sees their path strings and only the single declared input hash. Replacing a later part at the same path can reuse the old joined footage and metadata. Include every part’s content hash in join order before cache lookup. [ingest.ts:387](/home/sina/projects/.worktrees/cutwright/integration/packages/nodes/src/ingest.ts:387), [executor.ts:809](/home/sina/projects/.worktrees/cutwright/integration/packages/core/src/executor.ts:809)

6. **[major]** The encoder uses the requested frame rate to calculate `-t` and the GOP, but never sets the output rate. A 24-frame encode requested at 24 fps from a 30 fps source can pass verification with 24 frames at 30 fps, producing 0.8 seconds of picture where the caller expects 1 second. Set the output rate explicitly and verify the probed rate and frame count before publishing. [encode.ts:364](/home/sina/projects/.worktrees/cutwright/integration/packages/media/src/encode.ts:364), [encode.ts:438](/home/sina/projects/.worktrees/cutwright/integration/packages/media/src/encode.ts:438)

7. **[major]** Multipart ingest rebases each audio stream to zero without constraining it to the part’s video duration. An early part with a longer audio tail can move the next concat boundary, causing duplicated or truncated picture while the final frame-count check still passes. Trim or pad each part’s audio to its frame-derived duration and verify the join with video and audio markers. [ingest.ts:312](/home/sina/projects/.worktrees/cutwright/integration/packages/nodes/src/ingest.ts:312)

8. **[major]** The bridge collects all stdout and buffers stderr until a newline in the uncapped Node parent. A noisy tool can exhaust the parent heap despite its child memory cap. Bound response bytes, stderr line size, and retained tail bytes, and return a typed error when the response exceeds its limit. [bridge/spawn.ts:368](/home/sina/projects/.worktrees/cutwright/integration/packages/bridge/src/spawn.ts:368)

9. **[major]** Bridge redaction covers the human-readable stderr summary but forwards structured logs and attaches raw stderr and stdout to findings. An upstream exception containing a credential can still reach run logs or JSON output. Sanitize or omit raw diagnostics at every export boundary, including nested finding fields. [runner.ts:229](/home/sina/projects/.worktrees/cutwright/integration/packages/bridge/src/runner.ts:229), [runner.ts:415](/home/sina/projects/.worktrees/cutwright/integration/packages/bridge/src/runner.ts:415), [node.py:290](/home/sina/projects/.worktrees/cutwright/integration/py/cutwright_py/src/cutwright_py/node.py:290)

VERDICT: changes

## Result
done: Completed the read-only Phase P2 review and found one blocker and eight major issues.

## Changes
- none

## Checks
- `git diff phase-1..phase-2 --stat`: PASS (272 files changed)
- `git diff --check phase-1..phase-2`: FAIL (`py/tools/matte/src/matte/video.py:137`, blank line at EOF)
- `bash scripts/ci.sh` and `pnpm test:real`: not run (read-only review restricted to file reads and Git)

## Open questions
- none
