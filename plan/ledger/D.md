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
- 2026-12-10T23:07+0330 START P4.01 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P4.01
- 2026-12-10T23:07+0330 PARK P4.01 reason=every model rung failed ruling=root
- 2026-12-10T23:09+0330 START P4.01 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P4.01
- 2026-12-11T00:26+0330 REVIEW P4.01 verdict=changes findings=11 file=ember/logs/review-P4.01-r0.md
- 2026-12-11T00:26+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
2026-12-11T01:07+0330 FIX P4.01 round=1 sent=register CR-E3701/CR-W3701+docs, split takes into focused modules, strict per-line real containment with 9 named misses, untimed cap and untimed-only assignment, safe-parsed takes builder, node branch tests
2026-12-11T01:07+0330 NOTE P4.01 worker decisions pending root ruling: (1) Done-when read as strict containment (edges 0.5s, overlap>=90%, one hand take per candidate) with 9 named exceptions in match-takes.real.test.ts until root records a ruling or matcher follow-up clears them; (2) CR-E3701/CR-W3701 registered in this task because core findings scan otherwise fails CI; (3) compiler presentation wiring (#7) left to Lane A with TODO(lane-d) markers and a compiler-shaped params test pinning current defaults
- 2026-12-11T01:44+0330 PARK P4.01 reason=3 fix rounds without approve+green ruling=root
- 2026-12-11T02:50+0330 REVIEW P4.01 verdict=changes findings=10 file=ember/logs/review-P4.01-r0.md
- 2026-12-11T02:50+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
- 2026-12-11T05:48+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
- 2026-12-11T06:14+0330 REVIEW P4.01 verdict=approve findings=4 file=ember/logs/review-P4.01-r0.md
- 2026-12-11T06:14+0330 FIX P4.01 round=1 sent=see logs/P4.01.log
- 2026-12-11T06:16+0330 NOTE P4.01 merge conflict with lane/p4-d in this ledger resolved on t/P4.01 by merging lane and interleaving both sides chronologically; every line from both sides preserved verbatim
- 2026-12-11T06:31+0330 REVIEW P4.01 verdict=approve findings=2 file=ember/logs/review-P4.01-r1.md
- 2026-12-11T06:31+0330 FIX P4.01 round=2 sent=see logs/P4.01.log
- 2026-12-11T06:33+0330 NOTE P4.01 merge conflict with lane/p4-d in this ledger resolved again on t/P4.01 by merging lane and interleaving both sides chronologically; every line from both sides preserved verbatim
- 2026-12-11T06:49+0330 REVIEW P4.01 verdict=approve findings=4 file=ember/logs/review-P4.01-r2.md
- 2026-12-11T06:49+0330 FIX P4.01 round=3 sent=see logs/P4.01.log
- 2026-12-11T06:51+0330 NOTE P4.01 merge conflict with lane/p4-d in this ledger resolved again on t/P4.01 by merging lane and interleaving both sides chronologically; every line from both sides preserved verbatim
