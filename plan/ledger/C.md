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
- 2026-12-10T08:41+03:30 REVIEW P3.04 verdict=approve findings=0_blocker_0_major_5_minor file=t-P3.04/.cutroom-agent/review-P3.04.md
- 2026-12-10T08:42+03:30 DONE P3.04 merge=4d589d3 tests="COVERAGE_ENFORCE=1 pnpm --filter @cutroom/text test -- --coverage" -> pass (145/145, 99.29% lines, 93.75% branches; real 8/8)
- 2026-12-10T08:43+03:30 Ruling LC-2: Accept P3.04 minor findings & worker open-question choices — keep internal DP cost constants (10, 100+20/word, 50, 80), ignore overrides for segments absent from the cut variant, emit timed groups in segment order, keep chunk.ts at 410 lines and timeCaptionGroups at 61 lines, and defer CR-E5301 registry/docs to P3 Gate — keeps P3.04 clean and unblocks P3.06 immediately — low cost (isolated in chunk.ts/caption-times.ts).
- 2026-12-10T08:43+03:30 Proposal: Register P3.04 finding code in packages/core/src/findings/registry.ts (and generate docs/findings/CR-E5301.md) at P3 Gate: CR-E5301 (error, "Caption override word count mismatch", "Make the override word counts add up to the segment word count, and keep every highlighted phrase inside its group text.") — owned by Lane A; P3.04 uses local fallback until registered — affects P3.04, P3.05, P3.06, P3 Gate.
- 2026-12-10T08:45+03:30 START P3.06 worker=w-p3-06 worktree=/home/sina/projects/.worktrees/cutroom/t-P3.06
- 2026-12-10T10:39+03:30 REVIEW P3.06 verdict=approve findings=0_blocker_0_major_6_minor file=pane:w1:p91(plan-mode)
- 2026-12-10T10:41+03:30 DONE P3.06 merge=8c3d294 tests="COVERAGE_ENFORCE=1 pnpm --filter @cutroom/text test -- --coverage && pnpm --filter @cutroom/render test" -> pass (text 183/183 99.15% lines / 92.37% branches; render 3/3)
- 2026-12-10T10:42+03:30 Ruling LC-3: Accept P3.06 minor findings — keep CR-E1001 fallback for empty/absent highlight phrases until P3 Gate registration, defer window.__CUTROOM__.vars.lines_html harness mount, render test workspace devDeps (@cutroom/text, yaml, zod), preset-palette tone CSS rules, and scratch-copy marker injection to P5.02/P5.04/P5.05 — keeps P3.06 clean and unblocks P3.05 — low cost (isolated in dom.ts, blocks/captions/story, and story-captions.test.ts).
- 2026-12-10T10:42+03:30 Proposal: Register P3.06 highlight-phrase error code in packages/core/src/findings/registry.ts (and generate docs/findings/CR-E5302.md) at P3 Gate: CR-E5302 (error, "Caption highlight phrase missing or empty", "Make sure every highlight phrase is non-empty and appears in the line text.") and switch dom.ts:187,197 + dom.test.ts:215-223 from CR-E1001 — owned by Lane A; P3.06 uses CR-E1001 fallback until registered — affects P3.06, P3 Gate.
- 2026-12-10T18:46+0330 START P3.05 worker=ember-headless worktree=/home/sina/projects/.worktrees/cutroom/t-P3.05
- 2026-12-10T20:09+0330 REVIEW P3.05 verdict=changes findings=12 file=ember/logs/review-P3.05-r0.md
- 2026-12-10T20:09+0330 FIX P3.05 round=1 sent=see logs/P3.05.log
- 2026-12-10T20:17+0330 NOTE Root visual sign-off on P3.05 ASS golden sheet (tests/golden/ass/): inspected latin-highlight-inside-run.png, two-line-wrap-long-line.png, plain-persian.png — RTL order, Vazirmatn, ZWNJ, blue highlight, band box verified.
- 2026-12-10T21:19+0330 REVIEW P3.05 verdict=approve findings=5 file=ember/logs/review-P3.05-r1.md
- 2026-12-10T21:20+0330 FIX P3.05 round=2 sent=see logs/P3.05.log
- 2026-12-10T21:44+0330 REVIEW P3.05 verdict=approve findings=6 file=ember/logs/review-P3.05-r2.md
- 2026-12-10T21:47+0330 DONE P3.05 merge=68f3d17 tests="COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh" -> pass (root-verified, Ember tree)
