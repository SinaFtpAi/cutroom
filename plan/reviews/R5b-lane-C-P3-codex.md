Reviewed Lane C P3.03–P3.06 against the Cutwright constitution, the lane review checklist, and the task contracts. Two blockers affect rendered captions.

### Blockers

1. **ASS captions can switch one frame late (C3).** [packages/text/src/ass.ts:498](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/src/ass.ts:498) rounds frame boundaries to the nearest centisecond. At 30 fps, frame 2 occurs at 66.7 ms and serializes to 70 ms, so the old caption can persist into frame 2 and the new caption starts at frame 3. Choose a representable timestamp after the previous frame’s sample and at or before the target frame’s sample. Reject rates that cannot represent a requested boundary, and test the rendered frames on both sides of a cut.
2. **ASS attaches a Persian suffix to the wrong Latin word (C8).** [packages/text/src/ass.ts:698](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/src/ass.ts:698) writes the text without applying the shared bidi boundaries. The checked-in ASS golden places the ZWNJ suffix beside `agent` in `agent plan‌ت`, where it belongs beside `plan`. Apply the shared run boundaries with direction controls verified in libass, then replace the golden and assert the suffix position. [Corpus case](/home/sina/projects/.worktrees/cutwright/lane-p3-c/tests/fixtures/persian/corpus.yaml:182) · [ASS golden](/home/sina/projects/.worktrees/cutwright/lane-p3-c/tests/golden/ass/persian-suffix-zwnj-second-word.png)

### Majors

1. **ASS rejects valid highlights when it removes punctuation.** The override and DOM paths accept highlighting `دنیا.` in `سلام دنیا.`. Default ASS styling removes the period before resolving the phrase, so the same group aborts rendering. Resolve spans against the original text, then clip them to the retained text. [packages/text/src/ass.ts:688](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/src/ass.ts:688)
2. **Digit conversion mistakes Persian quantities for Latin terms.** The test for `Docker 1,000 کاربر دارد` preserves `1,000` under the Persian preset, although it counts users. Protect recognized Latin terms and version patterns separately from visual bidi runs, and expect `۱۰۰۰` in this case. [packages/text/src/digits.ts:79](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/src/digits.ts:79) · [packages/text/test/digits.test.ts:76](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/test/digits.test.ts:76)
3. **A valid segment ID can crash override lookup.** With an ordinary overrides object and a segment named `constructor`, the lookup returns an inherited function and `groupsFromOverrides` throws a `TypeError`. Use an own-property lookup and test that a segment with no matching override falls back to automatic grouping. [packages/text/src/chunk.ts:405](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/src/chunk.ts:405)
4. **Caption lint findings never reach the CLI (C4).** On this branch, the caption text lint helper is called only by tests. A schema-valid override containing an em dash passes the caption checks in `cutwright lint`, and ASS emits it. Run the shared checks on authored caption text during lint and on generated captions during preflight, with locations for both. [packages/text/src/rules.ts:422](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/src/rules.ts:422) · [packages/cli/src/commands/lint.ts:359](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/cli/src/commands/lint.ts:359)
5. **The HyperFrames goldens bypass the shipped mount path.** The harness injects individual line elements into the template, while the shipped mount accepts the `captionLinesToHtml` wrapper as a single flex child. Multiple lines inside that wrapper lose the configured gap and per-line centering. Style the wrapper as a caption stack and capture a multiline golden through `window.__CUTWRIGHT__.vars.lines_html`. [blocks/captions/story/style.css:52](/home/sina/projects/.worktrees/cutwright/lane-p3-c/blocks/captions/story/style.css:52) · [packages/render/test/story-captions.test.ts:321](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/render/test/story-captions.test.ts:321)
6. **The real-reel gate can pass without checking a reel.** Missing fixtures produce passing tests via early returns. The auto-chunk test also checks partitioning and timing without running the cue QA required by P3.04. Surface missing fixtures explicitly, fail the required real-world gate when inputs are missing, and run cue QA on the generated output. [packages/text/test/chunk.real.test.ts:226](/home/sina/projects/.worktrees/cutwright/lane-p3-c/packages/text/test/chunk.real.test.ts:226)

VERDICT: changes

## Result
done: Completed the read-only review and found two blockers and six major issues.

## Changes
- none

## Checks
- `git diff --check origin/integration..HEAD` on the requested paths: PASS
- `pnpm --filter @cutwright/text test`, `pnpm --filter @cutwright/render test`, and `pnpm test:real`: not run (the dispatch authorized file reads and read-only Git only)

## Open questions
- none
