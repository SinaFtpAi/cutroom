# Ledger: lane B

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
- 2026-12-10T02:35+03:30 START P2.01 worker=w-p2-01 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.01
- 2026-12-10T02:35+03:30 START P2.03 worker=w-p2-03 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.03
- 2026-12-10T02:45+03:30 START P2.06 worker=w-p2-06 worktree=/home/sina/projects/.worktrees/cutroom/t-P2.06
