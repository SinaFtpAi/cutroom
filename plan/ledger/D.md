# Ledger: lane D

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
- 2026-12-10T23:07+0330 START P4.01 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutwright/t-P4.01
- 2026-12-10T23:07+0330 PARK P4.01 reason=every model rung failed ruling=root
- 2026-12-10T23:09+0330 START P4.01 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutwright/t-P4.01
- 2026-12-11T00:26+0330 REVIEW P4.01 verdict=changes findings=11 file=ember/logs/review-P4.01-r0.md
- 2026-12-11T00:26+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
- 2026-12-11T01:44+0330 PARK P4.01 reason=3 fix rounds without approve+green ruling=root
- 2026-12-11T02:50+0330 REVIEW P4.01 verdict=changes findings=10 file=ember/logs/review-P4.01-r0.md
- 2026-12-11T02:50+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
- 2026-12-11T05:48+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
- 2026-12-11T06:14+0330 REVIEW P4.01 verdict=approve findings=4 file=ember/logs/review-P4.01-r0.md
- 2026-12-11T06:14+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
- 2026-12-11T06:31+0330 REVIEW P4.01 verdict=approve findings=2 file=ember/logs/review-P4.01-r1.md
- 2026-12-11T06:31+0330 FIX P4.01 round=2 sent=see logs/P4.01.log
- 2026-12-11T06:49+0330 REVIEW P4.01 verdict=approve findings=4 file=ember/logs/review-P4.01-r2.md
- 2026-12-11T06:49+0330 FIX P4.01 round=3 sent=see logs/P4.01.log
- 2026-12-11T07:04+0330 REVIEW P4.01 verdict=approve findings=4 file=ember/logs/review-P4.01-r3.md
- 2026-12-11T07:04+0330 PARK P4.01 reason=3 fix rounds without approve+green ruling=root
- 2026-12-11T11:04+0330 DONE P4.01 merge=18a7541 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified; resolved ledger conflict)
- 2026-12-11T11:15+0330 START P4.02 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutwright/t-P4.02
- 2026-12-11T12:02+0330 REVIEW P4.02 verdict=changes findings=13 file=ember/logs/review-P4.02-r0.md
- 2026-12-11T12:02+0330 FIX P4.02 round=1 sent=see logs/P4.02.log
- 2026-12-11T12:39+0330 REVIEW P4.02 verdict=changes findings=12 file=ember/logs/review-P4.02-r1.md
- 2026-12-11T12:39+0330 FIX P4.02 round=2 sent=see logs/P4.02.log
- 2026-12-11T13:21+0330 REVIEW P4.02 verdict=changes findings=10 file=ember/logs/review-P4.02-r2.md
- 2026-12-11T13:21+0330 FIX P4.02 round=3 sent=see logs/P4.02.log
- 2026-12-11T13:47+0330 REVIEW P4.02 verdict=changes findings=11 file=ember/logs/review-P4.02-r3.md
- 2026-12-11T13:47+0330 PARK P4.02 reason=3 fix rounds without approve+green ruling=root
- 2026-12-11T13:52+0330 DONE P4.02 merge=3ad6255 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified; R-17 ratified)
- 2026-12-11T23:49+0330 START P6.02 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutwright/t-P6.02
