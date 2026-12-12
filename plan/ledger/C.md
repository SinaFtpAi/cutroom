# Ledger: lane C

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
- 2026-12-11T12:59+0330 START P5.01 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P5.01
- 2026-12-11T13:39+0330 REVIEW P5.01 verdict=changes findings=11 file=ember/logs/review-P5.01-r0.md
- 2026-12-11T13:39+0330 FIX P5.01 round=1 sent=see logs/P5.01.log
- 2026-12-11T19:09+0330 REVIEW P5.01 verdict=changes findings=8 file=ember/logs/review-P5.01-r0.md
- 2026-12-11T19:09+0330 FIX P5.01 round=1 sent=see logs/P5.01.log
- 2026-12-11T19:10+0330 PARK P5.01 reason=3 fix rounds without approve+green ruling=root
- 2026-12-11T20:54+0330 REVIEW P5.01 verdict=approve findings=12 file=ember/logs/review-P5.01-r0.md
- 2026-12-11T21:00+0330 DONE P5.01 merge=7b88f49 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified, Ember tree)
- 2026-12-11T21:03+0330 START P5.02 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P5.02
- 2026-12-11T21:03+0330 START P5.11 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P5.11
- 2026-12-11T22:34+0330 REVIEW P5.02 verdict=changes findings=8 file=ember/logs/review-P5.02-r0.md
- 2026-12-11T22:34+0330 FIX P5.02 round=1 sent=see logs/P5.02.log
- 2026-12-11T22:41+0330 REVIEW P5.11 verdict=changes findings=10 file=ember/logs/review-P5.11-r0.md
- 2026-12-11T22:41+0330 FIX P5.11 round=1 sent=see logs/P5.11.log
- 2026-12-11T23:40+0330 REVIEW P5.02 verdict=approve findings=4 file=ember/logs/review-P5.02-r1.md
- 2026-12-11T23:43+0330 DONE P5.02 merge=48464e8 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified, Ember tree)
- 2026-12-11T23:43+0330 REVIEW P5.11 verdict=changes findings=7 file=ember/logs/review-P5.11-r1.md
- 2026-12-11T23:43+0330 FIX P5.11 round=2 sent=see logs/P5.11.log
- 2026-12-12T00:14+0330 REVIEW P5.11 verdict=changes findings=6 file=ember/logs/review-P5.11-r2.md
- 2026-12-12T00:14+0330 FIX P5.11 round=3 sent=see logs/P5.11.log
- 2026-12-12T20:59+0330 Ruling LC-1: P5.11 delivers 20 authored vertical starter blocks under blocks/starter/** (scope waiver for NOTICE, packages/graphics/test/starter-*.ts, packages/cli/test/blocks.test.ts, blocks/starter/**); formal R-19 ratification in integration/plan/decisions.md at gate.
- 2026-12-12T20:59+0330 DONE P5.11 merge=3eee052 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified, Ember tree)
- 2026-12-13T00:05+0330 DONE t/P5-c-codex-fixes merge=3aa9bb7 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (all 9 Codex R5b-lane-C-P5 findings fixed via opencode-20261212-210648-812f + opencode-20261212-234840-cb6b; local-only)
- 2026-12-13T00:12+0330 START P5.03 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P5.03
- 2026-12-13T01:08+0330 REVIEW P5.03 verdict=changes findings=8 file=ember/logs/review-P5.03-r0.md
- 2026-12-13T01:08+0330 FIX P5.03 round=1 sent=see logs/P5.03.log
- 2026-12-13T01:08+0330 FIX P5.03 round=1 sent=see logs/P5.03.log
- 2026-12-13T01:09+0330 PARK P5.03 reason=3 fix rounds without approve+green ruling=root
- 2026-12-13T01:10+0330 NOTE P5.03 correction: the second `FIX round=1` line and the 01:09 `PARK` came from a duplicate driver started by the supervising session by mistake (worktree busy, every rung refused). Ignore that PARK: the original driver continues fix round 1 as dispatch opencode-20261213-010827-2023.
- 2026-12-13T01:58+0330 REVIEW P5.03 verdict=changes findings=9 file=ember/logs/review-P5.03-r1.md
- 2026-12-13T01:58+0330 FIX P5.03 round=2 sent=see logs/P5.03.log
- 2026-12-13T02:27+0330 REVIEW P5.03 verdict=approve findings=2 file=ember/logs/review-P5.03-r2.md
- 2026-12-13T02:31+0330 DONE P5.03 merge=a067af4 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified, Ember tree)
- 2026-12-13T02:40+0330 DONE P5-c-codex-fixes-r2 merge=17cf5a1 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified by the supervising session; final Codex re-verify of these fixes still pending)
