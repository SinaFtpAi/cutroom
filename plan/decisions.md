# Cutroom decisions

Every decision and ruling, newest last. Decisions D-xx were made with Sina before the run; rulings R-xx are made by
the root during the run (leads' rulings stay in their ledgers). Format:
`<id> (<date>, <who>): <what> — <why> — <cost if wrong>`.

## Made before the run
- D-01 (2026-12-09, Sina): Name Cutroom, private repo on Sina's personal GitHub; not public — personal project, Remotion
  licence concerns irrelevant when private but company use still forbids Remotion code — renaming later is a search
  and replace.
- D-02 (2026-12-09, Sina): One pipeline for Sina and the company's creators — fixes reach everyone — company access
  to the private repo is handled later (git setup deferred by Sina).
- D-03 (2026-12-09, Sina): No Rust; TypeScript on HyperFrames plus the existing Python tools built in — render speed is
  not the bottleneck, agent effort is; proven code beats new code — native lightweight mode lost.
- D-04 (2026-12-09, Sina): No Remotion code or packages; learn from its docs and behaviour only — licence forbids
  derivatives and company use would need a paid licence — a few features rebuilt by hand.
- D-05 (2026-12-09, Sina): Agent tree Neon xhigh → Hydrogen high → Muse Ember 1.1 `#max`; no Claude in the run;
  Codex sol as extra reviewer when quota returns — Claude usage is tight — weaker cross-family review.
- D-06 (2026-12-09, Sina): Run on the GPU PC that has all of Sina's reels — real-world tests on real footage — Siavash
  story footage may be missing there (RW-7 has a fallback).
- D-07 (2026-12-09, Sina): Every step committed and pushed; the plan is live and updated by the orchestrators —
  pause and resume anywhere.
- D-08 (2026-12-09, Claude): HyperFrames is a dependency, not a fork; start from 0.10.27 if P0.05 proves it renders
  our compositions, otherwise 0.8.93 — upstream fixes for free — a breaking upstream change costs a pin bump.
- D-09 (2026-12-09, Claude): Edit specs are YAML with JSON Schema; internal canonical JSON — Studio already writes YAML
  with comments, which agents and Sina read easily — none.
- D-10 (2026-12-09, Claude): Node 22, pnpm, zod 4, commander, vitest, Playwright, fast-check, pino, `yaml`; Python 3.12
  uv workspace with pydantic 2, ruff, mypy strict — mainstream, well-known to every model — none significant.
- D-11 (2026-12-09, Claude): Media sync to Arvan S3 stays in Studio, not in Cutroom — storage is the workspace's job —
  none.
- D-12 (2026-12-09, Claude): `foley` (MMAudio) is not moved — non-commercial weights — no AI foley in Cutroom.
- D-13 (2026-12-09, Claude): Cutroom becomes an agent-kit product (`products/cutroom.md`) so the kit's worktrees,
  gates and dispatch work on it — kit integration for free — none.
- D-14 (2026-12-09, Claude): The root works on an `integration` branch in its own worktree and fast-forwards `main`
  after each passed gate — the kit keeps the main checkout for Sina — none.

## Later (not in this build)
- Public release; hosted review links; dubbing, translation, eye contact; desktop GUI; Windows-native rendering; a
  native Rust core for simple stories.

## Rulings during the run
- R-01 (2026-12-10, root): Use the two logged-in Antigravity profiles `pink` (second login) and `sinafathpourai` (main login) instead of `cutroom`, and handle the `agy --access full` folder-trust screen (`scripts/worker_access.py:190` omits `trustedWorkspaces` for `full`) by confirming `enter` on new lead worktrees until fixed in the kit — K.03 proved `agy` nesting (`agy -> agy -> opencode`) works cleanly, so the `plan/queue/` fallback is not needed — none; switching account names later is a flag change.
- R-02 (2026-12-10, Sina): All Gemini models run at `medium` effort (`gemini-4-hydrogen-medium` for leads and lane/plan reviewers, `gemini-4-neon-medium` for resumed root sessions) instead of `high`/`xhigh` — preserves Antigravity 5-hour and weekly quota across the overnight build — slightly less reasoning depth per orchestrator turn, offset by strict checklists and tests.
