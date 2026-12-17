# Cutwright orchestration

How the agent tree builds Cutwright: who does what, where every review sits, how work is saved, how the plan stays
live, and what happens when something breaks. Method adapted from Superpowers (`writing-plans`,
`subagent-driven-development`: fresh worker per task, spec-and-quality review, ledger, rulings) and spec-kit
(constitution, spec, plan, tasks), built on agent-kit's dispatch, panes, worktrees and gates.

## 1. The tree

```
                         ┌──────────────────────────────────────────┐
                         │ ROOT  Neon xhigh (agy, account "cutwright") │  one pane, all night
                         │ owns STATUS.md, decisions.md, main branch │
                         └───────────────┬──────────────────────────┘
          ┌──────────────────┬───────────┼───────────────┬──────────────────┐
   LEAD A (core)       LEAD B (media)  LEAD C (text+gfx)  LEAD D (render+qa)  LEAD E (app+docs)  LEAD F (factory)
   Hydrogen high       Hydrogen high   Hydrogen high      Hydrogen high       Hydrogen high     Hydrogen high
   at most 3 leads run at once (root schedules by task dependencies)
          │
   per lead: up to 2 WORKERS (Muse Ember 1.1 #max, opencode-go) + 1 TASK REVIEWER (Muse Ember 1.1 #max, read)
   machine-wide cap: 6 OpenCode panes at once
```

| Role | Model and tool | Access | Count |
|---|---|---|---|
| Root | `gemini-4-neon-xhigh`, Antigravity, account `cutwright` | full (needs Sina's yes, see §9) | 1 |
| Lead | `gemini-4-hydrogen-high`, Antigravity, account `cutwright` | full | ≤ 3 at once |
| Worker | `opencode-go/muse-ember-1.1-free#max`, OpenCode | write in its own worktree | ≤ 2 per lead |
| Task reviewer | `opencode-go/muse-ember-1.1-free#max`, OpenCode | read | ≤ 1 per lead |
| Lane reviewer | `gemini-4-hydrogen-high` (a lead of another lane, fresh pane) | read | 1 per lane per phase |
| Extra reviewer | `gpt-6.2-sol` (Codex, `medium`) when its weekly quota is back | read | at phase gates only |

Lanes and what they own:

| Lane | Packages and folders | Phases with work |
|---|---|---|
| A core | `schema`, `core`, `cli`, extension points | P0, P1, P7, P8.01, P9.12, P14.08, P14.09 |
| B media | `media`, `bridge`, `py/`, `nodes` for ingest, transcribe, cut, base, matte, head track, finishing, clips | P2, P3, P4, P6.11, P7.12, P8, P14.10 |
| C text and graphics | `text`, `graphics`, `blocks/`, caption nodes | P3, P5 |
| D render and QA | `render`, `qa`, `takes`, sound nodes, the judge, the HyperFrames pin (D-47) | P4, P5, P6, P8.08, P13.02 |
| E app and docs | `app` (was `preview`), `mcp`, `skills/`, `evals/`, `docs/`, `examples/`, `demo/`, presets, migration | P7, P10, P11, P12.09, P14.01, P14.03, P14.11 |
| F factory (D-28) | `db`, `server`, `agents`, `learn`, `deploy/` | P9, P12, P13, P14.02, P14.04 |

## 2. Reviewer placement map

Every arrow is a check. Nothing reaches `main` without passing every box above it.

```
 PLAN ─► [R0 plan review] ─► P1.01 stubs ─► [R1 interface freeze] ─► tasks ...
                                                                       │
 per task:  worker writes failing test ─► code ─► self-check (pastes outputs)
                 └─► [R2 task reviewer: fresh Muse, quality.md §3, read-only]
                 └─► [R3 lead verification: re-runs every command, spec compliance, merges task → lane]
 per lane per phase:                                    [R4 lane review: Hydrogen from another lane, quality.md §4]
 per phase:                                             [R5 phase gate: root runs testing.md §7 itself]
                                                        [R5b Codex sol review, when quota allows]
                                                        root merges lanes → integration, fast-forwards main, tags phase-N
 end:                                                   [R6 final system test: testing.md §8, root + usability worker]
```

- **R0 plan review (right after P0.02, before P0.03).** Two Hydrogen panes, read-only: one checks `architecture.md` and the task
  interfaces against `spec.md` (every feature has tasks, every task's interface exists); one checks `testing.md` and
  every task's tests (each acceptance has a test, each gate is runnable). Then the root runs the conflict scan
  (Superpowers preflight): every pair of tasks touching one file, every frozen item two lanes use, every dependency
  cycle. Output: `plan/reviews/R0-*.md` and rulings in `decisions.md`. The root fixes the plan before P1.
- **R1 interface freeze.** After P1.01 lands the compiling stubs, every lead that will use them reads them and
  answers "approve" or a numbered list. Root rules on disagreements. From here, frozen items change only by ruling.
- **R2 task reviewer.** A fresh Muse pane per task, read-only, prompt `prompts/task-reviewer.md`, input: the task
  file, the diff (`git diff lane...task`), the worker's report. Output: verdict and findings with file:line.
- **R3 lead verification.** The lead re-runs the task's commands, reads the reviewer's findings and the diff's key
  hunks, and either merges or sends one numbered fix list to the same worker. Max 3 fix rounds; then the lead
  re-plans the task (split it, or do the fix itself) or parks it with a ruling.
- **R4 lane review.** When a lane finishes its tasks in a phase, the root opens a fresh Hydrogen pane from another
  lane with `prompts/lane-reviewer.md`. Max 3 rounds.
- **R5 phase gate.** Root only. Runs the gate commands itself, looks at real-world outputs (stills, QA reports),
  writes `plan/reviews/P<N>-gate.md`, merges, tags, pushes.
- **R6 final system test.** `testing.md` §8.

## 3. Task flow (one task, end to end)

1. **Lead picks** the next task in its lane whose dependencies are `done` (task file `deps:`).
2. **Lead prepares**: `python3 -I scripts/worktree.py new cutwright t/<task-id> --from lane/<phase>-<lane> --tool
   opencode` (prints the worktree path); writes nothing in the task file (task files are read-only to leads).
3. **Lead opens the worker**: copy `plan/prompts/worker.md` to `<worktree>/.cutwright-agent/<task-id>.md` with
   `<task-id>` and `<N>` filled in (`.cutwright-agent/` is gitignored), then `python3 -I scripts/panes.py open opencode
   --name w-<task-id> --cwd <worktree> --task-file <worktree>/.cutwright-agent/<task-id>.md --model
   "opencode-go/muse-ember-1.1-free#max" --access write --report <worktree>/.cutwright-agent/report-<task-id>.md`.
4. **Worker** follows `prompts/worker.md`: reads the constitution, `quality.md`, the task, the interfaces it names;
   writes the failing test, runs it (fails), commits `test(<pkg>): <task-id> failing test for ...`, pushes; writes
   the code, runs the task's commands (pass), commits `feat|fix(<pkg>): <task-id> ...`, pushes; writes the report.
5. **R2**: lead opens `r-<task-id>` with `prompts/task-reviewer.md`, read access.
6. **R3**: lead verifies, then `git -C <lane worktree> merge --no-ff t/<task-id> -m "merge: <task-id> <title>"`,
   pushes the lane branch, appends the ledger line, closes both panes, runs `python3 -I scripts/worktree.py done
   cutwright t/<task-id>`.
7. **Lead commits its ledger** on the lane branch (`docs(plan): ledger <lane> <task-id> done`) and pushes.

### Phase overlap
Phase gates run in order, but a lane may start a later phase's task as soon as every dep of that task is merged
into `integration` (the root makes the lane branch for it). Example: after P1.01's early merge, lane B starts P2.01
while lane A finishes P1.

## 4. Git protocol (C11)

- Remote: Sina's private GitHub repo `cutwright` (set up before the night, §9). Push after **every** commit.
- Branches: `integration` (root only, in the root's worktree; the main checkout stays Sina's), `main` (moved only by
  the root with a fast-forward push `git push origin integration:main` after a passed gate); `lane/<phase>-<lane>` (e.g. `lane/p2-b`, made by the root from `integration` at phase start);
  `t/<task-id>` (one per task, from its lane branch).
- Commits: conventional (`feat`, `fix`, `test`, `refactor`, `docs`, `chore`, `ci`), scope = package, the task id in
  the subject, body says why. Stage files by name, never `git add -A` or `.`. Never force-push, never rewrite pushed
  history, never `--no-verify`.
- Merges: task → lane by the lead (`--no-ff`); lane → `integration` by the root at the phase gate (`--no-ff`), then
  fast-forward `main`, tag `phase-<N>` and push the tag. A lane branch that conflicts with `integration` merges
  `integration` in first and re-runs its tests.
- Ownership prevents conflicts: a task may only touch the files its task file lists; a file listed by two parallel
  tasks is a plan defect caught in R0.

## 5. The living plan (interactive)

Ownership (one writer per file, so merges never conflict):

| File | Writer | When |
|---|---|---|
| `plan/STATUS.md` | root | after every task merge it hears of, every phase event, every pause |
| `plan/decisions.md` | root | every ruling, every new dependency, every plan change |
| `plan/ledger/<lane>.md` | that lane's lead | after every task event (start, review, fix round, merge, park) |
| `plan/tasks/P<N>.md` | root only | to add, split, reorder or park tasks (leads propose in their ledger) |
| `plan/reviews/*.md` | the reviewer of that review | once per review |
| `plan/reports/<phase>.md` | root | at each phase gate |

Rules:
- **Start of every session** (any role): read `STATUS.md`, `decisions.md`, your ledger, and `git log --oneline -30`
  of your branch. Trust them over memory (Superpowers: after a crash, the ledger and git are the truth).
- **Proposing a plan change** (lead): ledger line `Proposal: <change> — why — affects <tasks>`. The root accepts or
  rejects with a ruling and edits the task file.
- **Splitting a task** that proves too big: lead proposes `<task-id>a`, `<task-id>b` with their own done conditions;
  root applies.
- **Adding a task**: anything discovered (a missing helper, a bug in another lane) becomes a proposal with the owner
  lane; never fixed silently in the wrong lane.
- `STATUS.md` always answers: current phase, each lane's state and running task, last merged task per lane,
  next three tasks, open rulings, quota state, how to resume.

## 6. Rulings, not stalls

When a choice comes up that the plan does not settle, the decider (lead inside its lane, root across lanes) decides,
writes `Ruling <id>: <what> — <why> — <cost if wrong>` (in `decisions.md` for the root, the ledger for a lead), and
continues. Only the four stops in `constitution.md` C12 wait for Sina; for those, the root writes the question in
`STATUS.md` under "Waiting on Sina", parks the affected tasks, and keeps every other lane running.

## 7. Failure handling

| Event | Response |
|---|---|
| Worker idle with no report | Lead reads its pane; answers from the task file; if the pane shows an error, closes it and reopens with the same task (the worktree keeps the pushed commits) |
| Worker fails 3 fix rounds | Lead re-plans: split, or narrower spec, or does the last fix itself; otherwise park with ruling |
| Task over 60 minutes of worker time | Lead checks the pane; if looping, stop and re-plan as above |
| Lead pane dies | Root reopens the lead with `prompts/lead.md`; the lead resumes from its ledger and git |
| Root pane dies | Sina (or the morning) runs the start command again; root resumes from STATUS.md |
| A test flakes | Never retry until green. Lead runs it 5 times; any failure is a bug task; quarantine only per kit `workflows/fix-ci.md` with a ruling |
| OpenCode Go usage limit | Leads stop opening workers; root writes `STATUS.md` "paused: opencode quota, resets <time>", keeps reviews and lane work that need no worker |
| Antigravity 5-hour limit | Root checks `python3 -I scripts/usage.py print`; if the reset is under 60 minutes, waits with a sleep loop then resumes; otherwise writes STATUS "paused: agy quota until <time>" and stops panes cleanly |
| Machine memory pressure | Leads hold new workers until `free -g` shows 4 GB available; heavy tests always take the heavy lock |
| Disk under 30 GB free | Root runs `cutwright cache prune` (once it exists) and deletes `~/.cache/cutwright/real/*` outputs of passed tests |

## 8. Budgets and caps

- At most 3 leads, 6 OpenCode panes, 1 heavy job, 1 GPU job at once. From P8, lane B (engines) may run beside lanes A
  and E; from P9, lane F runs beside lane E; the root keeps the 3-lead cap by dependencies.
- A task should fit one worker context: about 1 to 5 files, under about 400 changed lines; bigger is a plan defect.
- Fix rounds: 3 per task, 3 per lane review.
- The run ends when P14 passes, when every remaining task is parked or blocked, or at Sina's stop.

## 9. Before the night (human prerequisites, Sina)

1. Create the private GitHub repo `cutwright` (empty) and make the GPU PC able to push to it (SSH key or `gh auth
   login`). Tell the root the remote URL in `STATUS.md` → Setup (or in the start command).
2. Log the second Antigravity account in as profile `cutwright` (the kit command from task K.01).
3. Say yes to `full` access for the root and leads (needed: kit `write` access blocks `git commit` and `git push`,
   and the run must commit and push every step).
4. Confirm `$CUTWRIGHT_FIXTURES` (default `/home/sina/projects/studio`) has the reels named in `testing.md` §5.
5. Optional: an OpenRouter key with balance in Studio's `system/tools/openrouter/.env` for Gemini transcription
   tests (RW-7 uses the local engine otherwise).

## 10. Starting the tree

On the GPU PC, inside herdr, from the agent-kit root:
```bash
python3 -I scripts/worktree.py new cutwright integration --from main --tool antigravity   # prints <root-worktree>
python3 -I scripts/panes.py open agy --name cr-root --cwd <root-worktree> \
  --task-file <root-worktree>/plan/prompts/root.md --model gemini-4-neon-xhigh \
  --account cutwright --access full --report <root-worktree>/plan/reports/root-session.md
```
Before the very first run the repo does not exist yet: the first root session runs P0 from this plan folder
(`users/SinaFtpAi/tasks/studio/cutwright-engine/plan/`), and P0.02 copies the plan into the new repo.

Resume = the same two commands. The root's prompt makes it read `STATUS.md` first.
