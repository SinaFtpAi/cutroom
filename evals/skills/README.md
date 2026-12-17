# Cutwright skill evals

The skill evals (task P14.11, feature F-73) run fresh agents with only the
installed Cutwright skill pack and the neutral demo workspace, then grade the
result of twelve demo tasks. Graders check the workspace result and command
outputs, not the agent's path or wording.

## Layout

- `tasks/tasks.json`: the twelve demo tasks, each with id, owning skill, tags,
  workspace setup, grader and prompt. They cover editing a reel, fixing a
  caption on a range, adding a registry block, making story versions, cutting
  clips from the demo YouTube video, writing a new format, writing a sample
  extension, debugging seeded schema, text and YouTube chapters failures, and
  acting as a station agent on a note plus writing a self-host plan.
- `harness/setup.mjs`: builds each task workspace by copying a fresh
  `cutwright init --demo` workspace and applying the seeded state.
- `harness/graders.mjs`: one result-only grader per task, with named checks.
- `harness/reference.mjs`: reference solutions used only by the self-test to
  prove every grader fails on the seeded workspace and passes on a solved one.
- `harness/adapters.mjs`: installs the pack at project scope with
  `cutwright skills install` and runs a headless OpenCode, Codex, Claude Code or
  Antigravity CLI in the workspace.
- `harness/metrics.mjs`: counts commands and distinct finding codes, records
  minutes, aggregates a baseline and compares a new run to it.
- `harness/run.mjs`: the entry point for list, reference and fresh-agent
  modes.
- `test/evals.test.mjs`: pins the catalogue, skill graph, command tester,
  metrics, adapter command shapes and the grader before-fail/after-pass pair.
- `baseline.json`: the baseline future releases must not fall below. Its
  status stays `pending-fresh-agent-runs` until an authorized fresh-agent run
  records three CLIs; a measured baseline with lower success fails comparison.

## Commands

```sh
node --test evals/skills/test/evals.test.mjs
node evals/skills/harness/run.mjs --list
node evals/skills/harness/run.mjs --reference --json
node evals/skills/harness/run.mjs --cli opencode --cli codex --cli claude
```

Running fresh agents needs signed-in CLI quotas and costs minutes per task. A
run writes one JSON result per CLI and task when `--results <dir>` is passed,
and `--emit-baseline <file>` writes a measured baseline. Pass `--baseline
evals/skills/baseline.json` to refuse a regression once the baseline is
measured. Pass `--task <id>` to rerun one task after a skill fix.

## A failure becomes a fix

When a fresh-agent task fails, read its grader check and transcript, then fix
the cause in the owning skill line, finding hint or guard, rerun the task and
record the new numbers. Never loosen a grader or hide a failure by editing the
seeded workspace.
