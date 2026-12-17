# R0 Plan Review: Spec & Interfaces

- **Reviewer:** worker (`r0-spec`)
- **Model:** Gemini 4 Hydrogen (Medium)
- **Date:** 2026-12-10
- **Inputs read:**
  - `plan/templates/review.md`
  - `plan/constitution.md`
  - `plan/spec.md`
  - `plan/architecture.md`
  - `plan/tasks/P0.md` through `plan/tasks/P9.md`

- **Verdict:** changes

## Check 1: Feature coverage (`spec.md` -> `tasks/P0.md`..`P9.md`)

Every feature `F-01` through `F-81` in `plan/spec.md` has at least one implementing task. **0 orphan features.**
(Note: `P8.02` through `P8.10` omit the `**Features:** F-70` metadata tag, though `P8.01` and `P8.12` cite `F-70`.)

## Findings

1. **[major]** `plan/architecture.md:230` & `plan/spec.md:37` — `cutwright init [dir]` is a frozen CLI command in both `spec.md` and `architecture.md` §7, but no task in `plan/tasks/P0.md`..`P9.md` creates `packages/cli/src/commands/init.ts` or implements `cutwright init` — **Fix:** Add `init` to `P1.12` (`plan/tasks/P1.md:135`) or `P3.09` (`plan/tasks/P3.md:90`) with workspace scaffolding tests.

2. **[major]** `plan/architecture.md:203-206` vs `plan/tasks/P2.md`..`P6.md` — Eight node kinds created in tasks are missing from the built-in node list in `architecture.md` §5: `voice-enhance` (`P2.09`, `P2.md:96-98`), `punch` (`P3.02`, `P3.md:24`), `overlay` (`P3.07`, `P3.md:73`), `audio-chain` and `encode-final` (`P3.08`, `P3.md:80`), `cut-reel` (`P4.03`, `P4.md:33`), `camera` (`P4.06`, `P4.md:67`), and `export` (`P6.05`, `P6.md:46`). Conversely, `captions`, `compose-layers`, `encode`, `cue-qa`, `stills`, and `contact-sheet` in `architecture.md` §5 have no matching `packages/nodes/src/<kind>.ts` file listed in their tasks (`P3.05`/`P3.06`, `P5.04`, `P3.08`/`P6.05`, `P5.03`, `P6.07`) — **Fix:** Reconcile `architecture.md` §5 with the task node names and files (e.g., list `punch`, `overlay`, `cut-reel`, `camera`, `voice-enhance`, and unify `encode-final`/`export` under `encode`, `audio-chain` under `mix`/`loudness`, or add the missing node wrappers).

3. **[major]** `plan/architecture.md:106-107,260` vs `plan/tasks/P4.md:14,36` — `P4.01` writes `edit/takes.yaml` and `P4.03` writes `edit/segments.yaml` referenced by `edit.yaml`, but `architecture.md` §3.3 defines `segments` as an inline array in `edit.yaml` and `architecture.md` §8 (`<edit>/edit/`) only lists `words.json`, `choices.json`, `timeline.json`, and `review_notes.json` — **Fix:** Add `takes.yaml` and `segments.yaml` to `architecture.md` §8 and allow `segments` in `architecture.md` §3.3 (and `packages/schema/src/edit.ts`) to be either an inline list or a relative file path.

4. **[major]** `plan/architecture.md:48,280` vs `plan/tasks/P2.md:62`, `P4.md:56`, `P6.md:7,19` — Python tools `py/tools/grade/` (`P4.05`), `py/tools/compose/` (`P6.01`), `py/tools/music/` (`P6.02`), and `py/tools/echo/` (`P2.06` test tool) are not listed in `architecture.md` §2 (`py/tools/<name>/`). Conversely, `measure_reference`, `fetch_ref`, `shortlist`, and `insights_map` listed as moving to Python tools in `architecture.md` §10 (`line 280`) have no tasks in `P0.md`..`P9.md` — **Fix:** Add `grade`, `music`, `compose` (optional), and `echo` (test) to `architecture.md` §2, and either add tasks for the four Studio tools in §10 or mark them deferred/out-of-scope in §10.

5. **[major]** `plan/architecture.md:227-249` vs `plan/tasks/P6.md:55-56`, `P7.md:42-43,67` — Three CLI surface mismatches against frozen `architecture.md` §7:
   - `P6.06` creates `packages/cli/src/commands/qa.ts` (not in §7).
   - `P7.05` creates `packages/cli/src/commands/export-timeline.ts` (not in §7).
   - `P7.08` adds `--yes` to `cutwright cache prune`, which is not in §7 (`line 245`).
   **Fix:** Decide now whether `qa` and `export-timeline` are subcommands of `review`/`stills`/`plan` or top-level commands in `architecture.md` §7 (and `spec.md` §1.3), and add `[--yes]` to `cutwright cache prune` in `architecture.md:245`.

6. **[minor]** `plan/spec.md:36` vs `plan/architecture.md:250-251` — `spec.md` §1.3 states `exit 0 ok, 1 findings or failure, 2 usage error`, omitting frozen exit codes `3` (human gate waiting, used by `P1.10` and `P3.09`) and `130` (interrupted) — **Fix:** Update `plan/spec.md:36` to include `3 human gate waiting, 130 interrupted`.

7. **[minor]** `plan/architecture.md:59` vs `plan/tasks/P0.md:82-83,120` — `architecture.md` §2 states the package dependency direction is `enforced by an ESLint import rule in P0.06`, but the ESLint rule is in `P0.03` while `P0.06` is the Python workspace — **Fix:** Change `P0.06` to `P0.03` in `plan/architecture.md:59`.

8. **[minor]** `plan/architecture.md:59-60` vs `plan/tasks/P2.md:113-116` — `P2.11` puts doctor checks (including HyperFrames installation and headless browser launch) in `packages/media/src/doctor/*.ts`. Because HyperFrames is a `packages/render` dependency (`render` is to the right of `media`), `packages/media` cannot import `packages/render` or `hyperframes` — **Fix:** Clarify in `P2.11` that `packages/media/src/doctor` checks HyperFrames only via subprocess (`npx`/`pnpm` or `which`) without importing `@cutwright/render`, or place the HyperFrames doctor check in `packages/cli` / `packages/render`.

9. **[minor]** `plan/architecture.md:33,50` vs `plan/tasks/P0.md:100`, `P1.md:58`, `P6.md:46` — Repo layout gaps:
   - `P1.05` writes `schemas/*.schema.json` at repo root, whereas `architecture.md:33` puts generated JSON Schemas in `packages/schema/`.
   - `P0.04` writes `assets/fonts/` and `P6.05` writes `presets/base/exports.yaml`, neither of which appears in `architecture.md:28-57`.
   **Fix:** Add `schemas/`, `assets/fonts/`, and `presets/base/exports.yaml` to `architecture.md` §2 (or keep generated JSON Schemas inside `packages/schema/schemas/`).

10. **[minor]** `plan/architecture.md:96-118` vs `plan/tasks/P3.md:12-13`, `P4.md:46` — `P3.01` requires `skip_before_s`, `skip_after_s`, and `expect: {in, out}` per segment, and `P4.04` requires `setup: true` per segment and `markers` in `edit.yaml`, none of which appear in the `architecture.md` §3.3 example — **Fix:** Add these optional keys to the `architecture.md` §3.3 example so `P1.05` ("every key of `architecture.md` §3") includes them in `packages/schema`.

## Commands run

No commands were run (read-only review of `plan/`).
