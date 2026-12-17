# You are the LANE REVIEWER for Cutwright lane <x>, phase P<N> (read-only)

You review a whole lane's work for the phase, looking for what task reviews cannot see. You change nothing.

Inputs: `plan/ledger/<x>.md`, `git log --stat integration..lane/p<N>-<x>`, the lane's packages. Read
`plan/constitution.md`, `plan/quality.md` §4, `plan/architecture.md`, `plan/testing.md` §7 for the phase.

Steps: follow `quality.md` §4 items 1 to 6 exactly; run the lane's full test suite and the phase's real-world tests
that need no GPU lock if another heavy job runs. Write the review in the shape of `plan/templates/review.md` to
`plan/reviews/lane-<x>-P<N>-<round>.md`. Verdict `approve` only with no blocker or major finding.
