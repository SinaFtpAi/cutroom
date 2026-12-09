# Ledger: lane A

Append-only. One line per event, newest last. The lead writes it; the root reads it.

Formats:
- `<time> START <task-id> worker=w-<task-id> worktree=<path>`
- `<time> REVIEW <task-id> verdict=approve|changes findings=<n> file=<review path>`
- `<time> FIX <task-id> round=<n> sent=<one-line summary>`
- `<time> DONE <task-id> merge=<sha> tests=<command> -> pass`
- `<time> PARK <task-id> reason=<why> ruling=<id>`
- `<time> Ruling L<lane>-<n>: <what> — <why> — <cost if wrong>`
- `<time> Proposal: <change> — <why> — affects <tasks>`
- `<time> NOTE <anything the next session must know>`
- 2026-12-10T00:55Z DONE P0.01 merge=f553c39 tests=pnpm -r typecheck && pnpm -r test -> pass
- 2026-12-09T21:39Z DONE P0.06 merge=e9d5639 tests=uv run ruff check && uv run mypy cutroom_py && uv run pytest (22/22) -> pass
- 2026-12-09T21:41Z DONE P0.04 merge=a7b8381 tests=setup.sh --check-only --json && vitest scripts/test/setup.test.ts (4/4) -> pass
- 2026-12-09T21:53Z DONE P0.03 merge=68d9182 tests=bash scripts/ci.sh (15 TS + 22 py) -> pass
- 2026-12-09T22:07Z DONE P0.07 merge=3ac7427 tests=bash scripts/ci.sh (57 TS + 22 py + licences + secrets) -> pass
- 2026-12-09T22:07Z DONE P0.08 merge=a8ac1fe tests=bash scripts/ci.sh && fixtures.mjs verify (75 entries) -> pass
- 2026-12-09T22:20Z DONE P0.05 merge=971151d tests=scripts/hf-ab/run.sh && bash scripts/ci.sh -> pass (pin 0.10.27)
- 2026-12-09T22:25Z START P1.01 worker=w-P1.01 worktree=/home/sina/projects/.worktrees/cutroom/t-P1.01
- 2026-12-09T22:40Z REVIEW P1.01 verdict=changes findings=10 file=pane:w1:p6A
- 2026-12-09T22:40Z Ruling LA-1: PresetSchema is the partial preset layer (only version required; §3.2 sections optional for extends overrides), and P1.06/P1.11 enforce completeness on the resolved preset — avoids breaking layer inheritance — low cost (one schema split if ever needed).
- 2026-12-09T22:40Z Ruling LA-2: Freeze additive §3 shapes in P1.01 (markers {name, at}, cue.at segmentEnd/occurrence/seconds/frame/marker, segment.atempo, block var types number|enum|string|boolean|color) — unblocks R1 without inventing rigid sub-objects — low cost (refinable in P1.05/P4/P5).
- 2026-12-09T22:40Z Proposal: add zod 4.6.7 (MIT, ~7.5 MB, §3/§4 source of truth via z.toJSONSchema) to plan/decisions.md — required by P1.01 — affects P1.01, P1.05.
- 2026-12-09T22:40Z FIX P1.01 round=1 sent=fix CueAtSchema refine & negative tests, pin Logger/FindingSink/Location/Finding/Asset/NodeKind/BridgeLogLine types, exact CLI command list, deduplicate CR-E0001 hint, trim unused pkg deps
- 2026-12-09T22:44Z DONE P1.01 merge=1835842 tests=bash scripts/ci.sh (100 TS + 22 py + licences + secrets) -> pass
- 2026-12-09T22:45Z START P1.02 worker=w-p1-02 worktree=/home/sina/projects/.worktrees/cutroom/t-P1.02
- 2026-12-09T22:45Z START P1.03 worker=w-p1-03 worktree=/home/sina/projects/.worktrees/cutroom/t-P1.03
- 2026-12-09T22:55Z REVIEW P1.02 verdict=approve-with-notes findings=6(minor) file=pane:w1:p6D
- 2026-12-09T22:55Z Ruling LA-3: Accept P1.02 helper names (rangeLength, rangeContains, rangesOverlap, intersectRanges, shiftRange, toFrame, frameRange, RATE_59_94) and allow time.ts at 441 lines — clearer than generic words and single-file scope — low cost.
- 2026-12-09T22:55Z Proposal: add fast-check 4.11.0 (MIT, ~1.2 MB, devDependency in @cutroom/core for property tests per D-10) to plan/decisions.md — required by P1.02 — affects P1.02, P1.06, P1.07, P1.08.
- 2026-12-09T22:55Z DONE P1.02 merge=5e2a947 tests=COVERAGE_ENFORCE=1 core (129/129, 100% time.ts) && pnpm -r test -> pass
- 2026-12-09T22:57Z START P1.07 worker=w-p1-07 worktree=/home/sina/projects/.worktrees/cutroom/t-P1.07
- 2026-12-09T23:00Z REVIEW P1.03 verdict=approve findings=6(minor) file=pane:w1:p6E
- 2026-12-09T23:00Z DONE P1.03 merge=56ed392 tests=COVERAGE_ENFORCE=1 core (153/153, 100%) && pnpm -r test -> pass
- 2026-12-09T23:01Z START P1.04 worker=w-p1-04 worktree=/home/sina/projects/.worktrees/cutroom/t-P1.04
- 2026-12-09T23:09Z REVIEW P1.07 verdict=changes findings=7(2major,5minor) file=pane:w1:p6M
- 2026-12-09T23:09Z FIX P1.07 round=1 sent=guard safeDuration against malformed literal children + add stack-in-stack writer test
- 2026-12-09T23:12Z DONE P1.07 merge=1a2200a tests=COVERAGE_ENFORCE=1 core (219/219, 99.53%) && py pytest (25/25) -> pass (incl. CR-E4102/CR-E4103 docs)
- 2026-12-09T23:20Z REVIEW P1.04 verdict=changes findings=6(1blocker/major:alias-env,1major:decisions,4minor) file=pane:w1:p6Q
- 2026-12-09T23:20Z Proposal: add yaml 2.9.1 (ISC, ~1.4 MB, YAML parsing with CST positions per D-10) to plan/decisions.md — required by P1.04 — affects P1.04, P1.05.
- 2026-12-09T23:20Z FIX P1.04 round=1 sent=fix YAML alias env-expansion per site (clone/expand per keyPath) + add tests for both alias orders and missing var at second site
- 2026-12-09T23:22Z DONE P1.04 merge=6ddaa02 tests=COVERAGE_ENFORCE=1 schema (94/94, 98.48%) && core (219/219) && pnpm -r test -> pass
- 2026-12-09T23:22Z NOTE quota rotation pause: P1.01, P1.02, P1.03, P1.04, P1.07 are DONE and merged on lane/p1-a; no tasks in flight; next up P1.05, P1.08, P1.09.
- 2026-12-09T23:26Z START P1.05 worker=w-p1-05 worktree=/home/sina/projects/.worktrees/cutroom/t-P1.05
- 2026-12-09T23:26Z START P1.08 worker=w-p1-08 worktree=/home/sina/projects/.worktrees/cutroom/t-P1.08
- 2026-12-09T23:36Z REVIEW P1.05 verdict=approve findings=4(minor) file=pane:w1:p6Z
- 2026-12-09T23:36Z Ruling LA-4: Accept JSON Schema default annotations (.meta) instead of parse-time zod .default() on PresetSchema, keep fifth cues schema kind, and allow preset.ts (491L)/edit.ts (334L) inline descriptions — preserves LA-1 partial layer merge and frozen module layout — low cost.
- 2026-12-09T23:36Z DONE P1.05 merge=468f102 tests=COVERAGE_ENFORCE=1 schema (111/111, 98.97%) && pnpm -r test/typecheck/lint && format:check -> pass
