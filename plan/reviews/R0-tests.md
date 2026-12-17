# R0 Plan Review: Testing & Gates (`R0-tests`)

- **Reviewer:** r0-tests worker (pane `w1:p5F`)
- **Model:** Gemini 4 Hydrogen (Medium)
- **Date:** 2026-12-10
- **Inputs read:**
  - `plan/templates/review.md`
  - `plan/constitution.md`
  - `plan/testing.md`
  - `plan/quality.md`
  - `plan/tasks/P0.md` through `plan/tasks/P9.md`
- **Verdict:** changes

## Findings

1. **[blocker] `plan/testing.md:65` P0 gate requires `cutwright doctor (stub) green except allowed lines`, but the `doctor` CLI stub is not created until `P1.12` (`plan/tasks/P1.md:133-140`)** — Change the P0 gate in `plan/testing.md:65` to check `bash setup.sh --check-only --json` (from `P0.04`) instead of `cutwright doctor`, and verify `cutwright doctor (stub)` in the P1 gate (`plan/testing.md:66`).
2. **[blocker] `plan/tasks/P3.md:84` (`P3.08`) and `plan/testing.md:68` (P3 gate `RW-7`) require running Studio's `export_qa.py` through the Python bridge before `P6.06`, but no task in `P0`–`P3` wraps `export_qa.py` under `py/tools/`** — Add a task (or extend `P2.06`/`P3.08`) to wrap `$STUDIO/system/studio/tools/export_qa.py` as a `cutwright_py` bridge tool with contract tests, or defer `RW-7` export QA to P6 (keeping synthetic story render checks at P3).
3. **[blocker] `plan/testing.md:70` P5 gate requires `RW-4 stills`, which (`plan/testing.md:47`) requires composited stills showing graphics behind head and hands and a music beat-grid fit, but the Compositor (`P6.01`) and Music/beat grid (`P6.02`) are not built until P6** — Move `RW-4 stills` from the P5 gate (`plan/testing.md:70`) to the P6 gate (`plan/testing.md:71`), or limit the P5 gate check on reel 06 to uncomposited layer renders.
4. **[major] `plan/testing.md:71` (P6 gate) and `plan/tasks/P6.md:84` (`P6.09`) require `RW-1 and RW-2 complete`, while `plan/tasks/P7.md:54` (`P7.06` Migrate part 2) states `(RW-1, RW-2 use these edits)`** — Either move `P7.06` into P6 before `P6.09`, or explicitly specify hand-authored/fixture `edit.yaml` inputs for `RW-1` and `RW-2` in `P6.09` and remove the dependency claim from `P7.06`.
5. **[major] `plan/testing.md:51` defines `RW-8` ("30 minutes of mixed reels", 3 edits in a row under memory caps + forced kill resume), but no task in `P0`–`P9` implements or wires an `RW-8` test** — Add a task (in P6 or P7, e.g., `P6.09` or `P7.08`) that writes the `@real` `RW-8` stability and kill-resume test so `pnpm test:real` covers all RW rows at `P9.04`.
6. **[major] `plan/testing.md:66` (P1 gate) requires "all unit, property and contract tests; coverage floors", but `bridge` is not implemented until `P2.06` (`plan/tasks/P2.md:59-70`) while `plan/testing.md:8` enforces 95% lines / 90% branches on `bridge` from P1, and Python bridge / HyperFrames contract tests do not exist yet in P1** — Clarify in `plan/testing.md:66` that P1 runs only OTIO (`P1.07`) and CLI envelope (`P1.12`) contract tests, and either keep `packages/bridge/src/protocol.ts` in `P1.01` pure types/zod schemas with no unimplemented stub functions or exempt `bridge` from the 95%/90% coverage floor until `P2.06`.
7. **[major] `plan/testing.md:69` (P4 gate) requires `RW-5 migrate` and `RW-1 up to the base and matte nodes`, but `RW-5` pass criteria (`plan/testing.md:48`) include rendering and export QA, and `compile/reel.ts` (`P6.09`) is still a `planned`-node stub in P4** — Clarify in `plan/testing.md:69` that P4 gate checks `RW-5` `cutwright migrate` + `lint` only (full `RW-5` render at P6/P9), and clarify whether `RW-1 up to the base and matte nodes` runs via `cutwright run --until` (requiring `P4.01`–`P4.08` nodes to be wired in `compile/reel.ts` during P4) or via `@real` vitest suites.
8. **[minor] `plan/tasks/P1.md:118-119` (`P1.10`) specifies a test for overlapping heavy locks, but omits tests for GPU lock, memory budget sum, and the 4K decoder count limit required by `P1.10` Do (`plan/tasks/P1.md:112-113`) and P2 gate's "machine-guard tests" (`plan/testing.md:67`)** — Add explicit unit tests in `P1.10` for GPU lock exclusion, memory budget concurrency throttling, and 4K decoder limit = 1.
9. **[minor] `plan/tasks/P4.md:60-61` (`P4.05` Grade) and `plan/tasks/P6.md:59-60` (`P6.06` Export QA) specify only `@real` `Done when` checks without synthetic/unit tests** — Add explicit synthetic fixture tests in `P4.05` (Rec.709/HLG/Apple Log detection and `CR-W3401` out-of-range face luma) and `P6.06` (one failing synthetic fixture per `E7xxx` check) so CI without `$CUTWRIGHT_FIXTURES` still exercises these paths.
10. **[minor] `plan/tasks/P2.md:57` (`P2.05` Frame server) tests 200 random seeks on "the synthetic 4K fixture", which is not listed in `P0.08` `make.sh` (`plan/tasks/P0.md:149-150`, `plan/testing.md:20-22`) or `P2.05` `Files:`** — Add the 4K synthetic fixture (under 5 MB) to `tests/fixtures/media/make.sh` in `P0.08` or explicitly to `P2.05`.
11. **[minor] `plan/tasks/P8.md:4,20-46` instructs every skill task (`P8.03`–`P8.09`) to add its commands to `P8.10` and run the tester, but `P8.03`–`P8.09` do not list `P8.10` in `Deps:`** — Add `P8.10` to `Deps:` for `P8.03`–`P8.09` (or move `P8.10` to depend only on `P8.02` and run it as a final check after `P8.09`).
12. **[minor] Contract tests for CLI `--json` envelopes (`plan/testing.md:15`) and `blocks lint` (`plan/testing.md:17`) are not explicitly wired into `ci.sh` or later CLI/block tasks (`P3.09`+, `P5.01`, `P5.06`)** — Add `cutwright blocks lint` to `scripts/ci.sh` in `P5.01`, add `band` × Persian corpus golden stills to `P5.06`, and specify a shared `Envelope` schema test covering every subcommand in `P7.07` (or per CLI task).
13. **[minor] `plan/testing.md:78` lists `pnpm test:real (all RW rows)` in the Final system test, whereas `RW-6` (`plan/testing.md:49`) is a manual/agent usability test (step 3 of §8)** — Clarify `plan/testing.md:78` to read `pnpm test:real (RW-1..RW-5, RW-7, RW-8)` with `RW-6` covered by step 3.

## Commands Run

Read-only review; no tests or build commands were run (target repo is plan-only at this stage).
