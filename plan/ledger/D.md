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
2026-12-11T01:07+0330 FIX P4.01 round=1 sent=register CR-E3701/CR-W3701+docs, split takes into focused modules, strict per-line real containment with 9 named misses, untimed cap and untimed-only assignment, safe-parsed takes builder, node branch tests
2026-12-11T01:07+0330 NOTE P4.01 worker decisions pending root ruling: (1) Done-when read as strict containment (edges 0.5s, overlap>=90%, one hand take per candidate) with 9 named exceptions in match-takes.real.test.ts until root records a ruling or matcher follow-up clears them; (2) CR-E3701/CR-W3701 registered in this task because core findings scan otherwise fails CI; (3) compiler presentation wiring (#7) left to Lane A with TODO(lane-d) markers and a compiler-shaped params test pinning current defaults
