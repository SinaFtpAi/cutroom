---
name: cutwright-triage
description: Triage new Cutwright engine issues before the weekly audit: group related issues, suggest near-duplicate merges and draft one fix task per fix candidate in the Cutwright task shape. Use when a triage agent job runs or the owner prepares the weekly issues audit.
cutwright-version: ">=0.1.0 <1.0.0"
---

# Issue triage

The triage agent runs before each weekly issues audit (`plan/factory.md` section 7). It reads the new engine issues and their events, groups them, suggests merges for near-duplicates, and drafts one fix task for each fix candidate. It writes drafts only: never code, never an issue verdict and never a state change. The owner decides every verdict in the audit.

## Read first

- The triage bundle from the job: every new issue (`open`, `fix` and `regressed`) with its events, near-duplicate links and failing edits.
- `plan/templates/task.md`: every task draft uses exactly its fields and order.
- `plan/factory.md` section 7: fingerprint grouping, near-duplicate threshold 0.8, `fix` becomes a Cutwright task, and `idea` events wait for the owner.

## Steps

1. Read every issue and all of its events, oldest first. Check its code, node kind, preset family, edit ids and finding text.
   Done when: every issue in the bundle is in exactly one group with a short title and a one-sentence reason.
2. Suggest merges for near-duplicates. Use the issue near-duplicate links and the events, and merge only when both issues describe the same failure.
   Done when: at most one merge suggestion per issue, the target is another issue in the bundle, and no target is itself a suggestion source.
3. Choose fix candidates. Any `fix` or `regressed` issue is a candidate; an `open` issue is a candidate unless all its events are `idea`. A candidate also needs at least one event that names an edit for the regression fixture; an issue with no edit id stays group-only. Idea events always wait for the owner.
   Done when: each fix candidate has a task draft and every other issue has none.
4. Draft each fix task in Cutwright's task shape from `plan/templates/task.md`: Lane, Deps, Features, Size, Read, Files, Do, Tests, Commands, Done when and Not. The failing edit from the issue events is the regression fixture in Tests, named with its edit id and event ids. Files names only the fix and its regression test. Steps stay as a draft for the normal Cutwright development flow; nothing is applied here.
   Done when: every task draft carries all task shape fields, the regression fixture, and no instruction to run on a live server or production database.
5. Reply with one JSON object and no prose outside it: `groups`, `mergeSuggestions` and `taskDrafts` in the shapes below. Each task draft has `issueId`, `title`, `lane`, `deps`, `features`, `size`, `read`, `files`, `steps`, `tests`, `commands`, `doneWhen` and `not`.
   Done when: the reply validates against the bundle contract: every issue grouped, merge suggestions canonical, and exactly one task draft per fix candidate.
6. Stop after the reply. Do not edit files, change an issue state, record a verdict or open a proposal.
   Done when: only drafts were written on the issues, and no code or state changed.

## Reference

- `groups`: `{title, issueIds, reason}`.
- `mergeSuggestions`: `{issueId, targetIssueId, reason, similarity?}`.
- `taskDrafts`: one per fix candidate; `size` is `S`, `M` or `L`; `features` are feature ids such as `F-132`; `tests` names the regression test from the failing edit.
- A malformed reply writes no drafts. The run returns the validation issues so the caller can fix the job and retry.
- To inspect issues by hand, use `cutwright issues list --json` and `cutwright issues show <fingerprint> --json`.

## Next

- The owner runs the weekly issues audit and gives each issue one verdict: `fix`, `wontfix`, `duplicate` or `needs-info`.

## Related

- [cutwright-debug](../cutwright-debug/SKILL.md): explains a finding code and its fix.
- [cutwright-develop](../cutwright-develop/SKILL.md): turns an approved fix task into a reviewed change with a regression test.
