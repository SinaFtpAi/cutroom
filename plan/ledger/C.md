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
- 2026-12-10T04:38+03:30 START P3.03 worker=w-p3-03 worktree=/home/sina/projects/.worktrees/cutroom/t-P3.03
- 2026-12-10T04:57+03:30 REVIEW P3.03 verdict=approve findings=0_blocker_0_major_5_minor file=t-P3.03/.cutroom-agent/review-P3.03.md
- 2026-12-10T04:58+03:30 DONE P3.03 merge=8bb529c tests="COVERAGE_ENFORCE=1 pnpm --filter @cutroom/text test -- --coverage" -> pass (108/108, 98.93% lines, 93.67% branches)
- 2026-12-10T04:58+03:30 Ruling LC-1: Accept P3.03 minor confirmations — keep CR-W5203 partial-run warning for saved-markup consumers, auto-break suffixed second Latin words per 2026-11-16 playbook lesson (visual proof in P3.06), drop grouping separators between unprotected digits in convertDigits, and accept 530/374 line counts in bidi.ts/rules.ts (task fixed the 4 filenames) — keeps P3.03 clean and unblocks P3.04 — low cost (isolated helpers, easy to adjust after P3.06 goldens).
- 2026-12-10T04:58+03:30 Proposal: Register P3.03 finding codes in packages/core/src/findings/registry.ts (and generate docs/findings/*.md) at P3 Gate: CR-E5201 (error, "Thousands separator in a Persian number", "Remove the thousands separator from the number; Persian numbers are written without one, for example ۱۴۰۰."), CR-E5202 (error, "Em dash or en dash in text", "Replace the em dash or en dash with a hyphen or reword the sentence."), CR-W5203 (warning, "Highlight splits a Latin run", "Keep the whole Latin run together and put the highlight on a span inside it.") — owned by Lane A; P3.03 uses local fallback until registered — affects P3.03, P3.04, P3.06, P3 Gate.
- 2026-12-10T05:00+03:30 START P3.04 worker=w-p3-04 worktree=/home/sina/projects/.worktrees/cutroom/t-P3.04
