# Cutroom: master plan

Cutroom is Sina's private editing engine for agents. One repo, one setup command, one pipeline for Sina's own
reels and for the company's creators (Sina, Sepehr, Siavash and later ones). An agent edits a reel or a story by
writing a short spec file against a creator preset and running `cutroom` commands; it never writes a build
script again.

This folder is the living plan. It is written once by Claude (2026-12-09) and then **kept current by the
orchestrators** while they build (see `orchestration.md` → Living plan). When the repo exists, task P0.02 copies
this folder to `plan/` in the repo, and from then on the repo copy is the only one that changes.

## Read in this order

| File | What it holds | Who must read it |
|---|---|---|
| `constitution.md` | The non-negotiable rules. Overrides everything below it. | Everyone, every session |
| `spec.md` | What Cutroom does: every feature, grouped by phase, each with its acceptance test | Root, leads; workers read their feature's section |
| `architecture.md` | Repo layout, packages, the frozen interfaces (types, schemas, protocols, CLI) | Root, leads; workers read the parts their task names |
| `quality.md` | The quality bar: code rules, error UX, comments, review checklists | Everyone |
| `testing.md` | Unit, contract, golden, real-world and usability tests; fixtures; commands | Everyone |
| `orchestration.md` | The agent tree, reviewer placements, gates, git protocol, living plan, quota and failure handling | Root, leads |
| `skills.md` | The skills Cutroom ships for agents, and their sources | Leads of P8, root |
| `tasks/P0.md` … `tasks/P9.md` | Every task, in order, with files, interfaces, tests and done conditions | Root, leads; a worker gets one task |
| `prompts/` | The exact start prompts for root, lead, worker, task reviewer and lane reviewer | Whoever starts that role |
| `templates/` | Task file, ledger, status, decision and morning-report shapes | Root, leads |
| `STATUS.md` | Live state: phase, lanes, what runs now, what is next. Root owns it. | Everyone, at every start |
| `decisions.md` | Every decision already made, and every ruling made during the run | Everyone |
| `ledger/` | One append-only ledger per lane | The lane's lead; root reads |

## Decisions already made (do not reopen)

The full list with reasons is in `decisions.md`. In short:

- Name: **Cutroom** (repo `cutroom`, CLI `cutroom`). Private, personal GitHub. Shared by Sina's and the company's
  pipelines: there is no second pipeline.
- Stack: TypeScript on Node 22 LTS, pnpm workspace, HyperFrames pinned as the graphics renderer; the existing Python
  tools become built-in nodes through one typed bridge; ffmpeg from the system. No Rust. No Remotion code.
- Speed of rendering is not the goal. **Agent effort per edit** is: a routine edit must take a short spec, no code.
- Quality bar: it must feel like a product a strong company shipped: strict types, typed errors with fix hints,
  no surprises, tested to the bone (`quality.md`, `testing.md`).
- Agent tree: Neon xhigh root, Hydrogen high leads, Muse Ember 1.1 `#max` workers; no Claude in the run; Codex sol
  joins as an extra reviewer when its quota resets (`orchestration.md`).
- The run computer is Sina's GPU PC (RTX 4070 Ti SUPER), which has agent-kit, herdr, OpenCode Go and Antigravity, and
  all of Sina's reels for real-world tests.
- Every task commit is pushed at once, so the run can stop and continue at any task.

## How to start the run

1. Sina does the human prerequisites in `tasks/P0.md` → "Before the night" (GitHub repo, the second Antigravity
   login, fixtures root).
2. On the GPU PC, from the agent-kit root, open the root pane with the prompt in `prompts/root.md`
   (`orchestration.md` → Starting the tree gives the exact command).
3. The root reads `STATUS.md` and continues from the first task that is not `done`. The same command resumes a
   paused run.
