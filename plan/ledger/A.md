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
