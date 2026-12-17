# Cutwright: master plan

Cutwright is an editing engine and factory for agents, built by Sina and kept generic so it can be published later
(constitution C17). An agent edits a reel, a story or a YouTube video by writing a short spec file against a creator
preset and running `cutwright` commands; it never writes a build script again.

**From P7 on, Cutwright becomes a factory** (`factory.md`, decided with Sina on 2026-12-12) that any team can
self-host: a 24/7 server with its own PostgreSQL database (external or bundled), a job scheduler shared by many
operators and projects inside a bounded share of the machine, and one web app (in any browser, a phone, or Claude
Code's browser pane) in English or Persian where a person approves every station with short notes on time ranges,
live progress bars show every render and the queue, and every button or command-box request is carried out by an
agent. Agents on the server draft and revise every station; two improvement loops (format taste, engine issues) learn
only through tested proposals; a small fix such as a caption typo re-renders only the chunks it touches.

**Studio is separate.** Studio, Sina's company's instance (its creators, formats, server, central database, theme and
extensions), is planned in `studio.md` and built only after Cutwright P14 is finished and tagged `v1.0.0` (D-40,
D-41). Then Sina sets it up on the server, tests and fixes it, and hands it to the operators.

This folder is the living plan. It is written once by Claude (2026-12-09) and then **kept current by the
orchestrators** while they build (see `orchestration.md` → Living plan). When the repo exists, task P0.02 copies
this folder to `plan/` in the repo, and from then on the repo copy is the only one that changes.

## Read in this order

| File | What it holds | Who must read it |
|---|---|---|
| `constitution.md` | The non-negotiable rules. Overrides everything below it. | Everyone, every session |
| `factory.md` | What Cutwright becomes after the engine (generic; §0 draws the line to Studio): stations, approvals, operators and the scheduler, agents on the server, quality, the two learning loops, CPU-first engines, data placement | Root, leads of P7 to P14, every worker of P8 to P14 |
| `spec.md` | What Cutwright does: every feature, grouped by phase, each with its acceptance test | Root, leads; workers read their feature's section |
| `architecture.md` | Repo layout, packages, the frozen interfaces (types, schemas, protocols, CLI) | Root, leads; workers read the parts their task names |
| `quality.md` | The quality bar: code rules, error UX, comments, review checklists | Everyone |
| `testing.md` | Unit, contract, golden, real-world and usability tests; fixtures; commands | Everyone |
| `orchestration.md` | The agent tree, reviewer placements, gates, git protocol, living plan, quota and failure handling | Root, leads |
| `skills.md` | The connected skill pack Cutwright ships for any agent, how it is built, tested and installed | Lead of lane E, root |
| `parity.md` | Every HyperFrames capability and old Studio tool with its Cutwright home; nothing is lost (D-46) | Leads of P5, P6, P7, root at every gate |
| `tasks/P0.md` … `tasks/P14.md` | Every task, in order, with files, interfaces, tests and done conditions | Root, leads; a worker gets one task |
| `prompts/` | The exact start prompts for root, lead, worker, task reviewer and lane reviewer | Whoever starts that role |
| `templates/` | Task file, ledger, status, decision and morning-report shapes | Root, leads |
| `STATUS.md` | Live state: phase, lanes, what runs now, what is next. Root owns it. | Everyone, at every start |
| `decisions.md` | Every decision already made, and every ruling made during the run | Everyone |
| `studio.md` | Studio, the company instance, built after Cutwright v1.0.0; no Cutwright task reads it except P14.07 | Root at the end of P14 |
| `ledger/` | One append-only ledger per lane | The lane's lead; root reads |

## Decisions already made (do not reopen)

The full list with reasons is in `decisions.md`. In short:

- Name: **Cutwright** (repo `cutwright`, CLI `cutwright`). Private, personal GitHub until a public release. Generic
  (C17): Studio and any other team run the same engine as an instance; there is no second pipeline.
- Stack: TypeScript on Node 22 LTS, pnpm workspace, HyperFrames pinned as the graphics renderer; the existing Python
  tools become built-in nodes through one typed bridge; ffmpeg from the system. No Rust. No Remotion code.
- Speed of rendering is not the goal. **Agent effort per edit** is: a routine edit must take a short spec, no code.
- Quality bar: it must feel like a product a strong company shipped: strict types, typed errors with fix hints,
  no surprises, tested to the bone (`quality.md`, `testing.md`).
- Agent tree: Neon xhigh root, Hydrogen high leads, Muse Ember 1.1 `#max` workers; no Claude in the run; Codex sol
  joins as an extra reviewer when its quota resets (`orchestration.md`).
- The build machine is Sina's PC, which has agent-kit, herdr, OpenCode Go and Antigravity, and all of Sina's reels
  for real-world tests (the real-footage suite stays private; shipped tests use the demo workspace). Studio's tools
  have run without its GPU since 2026-12-10, so every test must pass on CPU (C9); the build never touches a
  production machine or database (C16).
- Skills and parity (D-45, D-46): one connected skill pack for any agent CLI, measured by evals; a parity ledger
  and suite so nothing HyperFrames or the old Studio tools can do is lost; HyperFrames kept on the latest stable
  (0.10.40 from P5.00, D-47).
- Structure is guarded (C18, Sina's most important rule): a structure map and fitness tests on every commit from
  P7.11, ADRs for structural changes, the same in Studio.
- Every task commit is pushed at once, so the run can stop and continue at any task.
- Factory (D-15 to D-47): PostgreSQL (external or bundled) and a Postgres job queue; the app with versioned data and
  a nightly plain-file export; a bounded slice of a possibly shared machine; English and Persian, themes and
  extension points; many operators and projects scheduled by
  priority, deadline and fair share; a person approves every station (C13); agents on the server with provider
  ladders and budgets; learning only through tested proposals and the owner's yes (C14); improvement data stays on the
  instance (C15); CPU-first engines picked by `cutwright bench` (C9); YouTube kind in P14; Meta publishing later.
- Phases: P0 to P6 engine; P7 CLI surfaces and issue capture; P8 CPU engines; P9 server and database; P10 app; P11
  knowledge (skills, docs, formats, demo workspace); P12 agents on the server; P13 learning and quality; P14 generic,
  self-hostable, accepted, `v1.0.0`. After that, Studio S1 to S4 (`studio.md`).

## How to start the run

1. Sina does the human prerequisites in `tasks/P0.md` → "Before the night" (GitHub repo, the second Antigravity
   login, fixtures root).
2. On the build machine, from the agent-kit root, open the root pane with the prompt in `prompts/root.md`
   (`orchestration.md` → Starting the tree gives the exact command).
3. The root reads `STATUS.md` and continues from the first task that is not `done`. The same command resumes a
   paused run.
