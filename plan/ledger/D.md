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
- 2026-12-11T23:49+0330 START P6.02 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P6.02
- 2026-12-12T21:11+0330 REVIEW P6.02 verdict=changes findings=12 file=ember/logs/review-P6.02-r0.md
- 2026-12-12T21:11+0330 FIX P6.02 round=1 sent=see logs/P6.02.log
- 2026-12-12T23:57+0330 REVIEW P6.02 verdict=changes findings=9 file=ember/logs/review-P6.02-r1.md
- 2026-12-12T23:57+0330 FIX P6.02 round=2 sent=see logs/P6.02.log
- 2026-12-13T00:33+0330 REVIEW P6.02 verdict=changes findings=7 file=ember/logs/review-P6.02-r2.md
- 2026-12-13T00:33+0330 FIX P6.02 round=3 sent=see logs/P6.02.log
- 2026-12-13T02:37+0330 REVIEW P6.02 verdict=changes findings=5 file=ember/logs/review-P6.02-r0.md
- 2026-12-13T02:37+0330 FIX P6.02 round=1 sent=see logs/P6.02.log
- 2026-12-13T02:54+0330 REVIEW P6.02 verdict=changes findings=3 file=ember/logs/review-P6.02-r1.md
- 2026-12-13T02:54+0330 FIX P6.02 round=2 sent=see logs/P6.02.log
- 2026-12-13T03:11+0330 REVIEW P6.02 verdict=changes findings=1 file=ember/logs/review-P6.02-r2.md
- 2026-12-13T03:11+0330 FIX P6.02 round=3 sent=see logs/P6.02.log
- 2026-12-13T03:40+0330 REVIEW P6.02 verdict=changes findings=4 file=ember/logs/review-P6.02-r3.md
- 2026-12-13T03:40+0330 PARK P6.02 reason=3 fix rounds without approve+green ruling=root
