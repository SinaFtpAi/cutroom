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
- R-03 (2026-12-10, root): Reconcile R0 plan review findings (`R0-spec.md`, `R0-tests.md`): move `cutroom doctor (stub)` from P0 gate to P1 gate (P0 gate checks `setup.sh --check-only --json`), start `bridge` 95%/90% coverage floor at P2.06, move composited `RW-4` stills + beat grid to P6 gate (P5 checks uncomposited layers), clarify P4 gate (`RW-5` migrate+lint only; `RW-1` up to matte) and §8 `test:real` (`RW-1..RW-5, RW-7, RW-8`), add `cutroom init` to `P1.12`, add GPU/memory/4K tests to `P1.10`, add synthetic 4K fixture to `P0.08`, add missing node names/CLI flags/optional edit keys to `architecture.md`, and fix `P0.06` → `P0.03` typo — prevents phase-gate deadlocks and interface drift — none.
- R-04 (2026-12-10, root): Record P0.01/P0.06 dependencies and allow `PSF-2.0` (Python Software Foundation License, permissive, required by `typing_extensions==4.16.0` from `pydantic`) in C6/P0.07 allowlist: TS devDeps `typescript@5.9.3` (Apache-2.0), `vitest@3.2.7` (MIT); Python `pydantic>=2` (MIT), `pytest` (MIT), `ruff` (MIT), `mypy` (MIT), `opentimelineio==0.18.1` (Apache-2.0, dev-only), `pip-licenses` (MIT) — required by D-10/P0.06 — none.
- R-05 (2026-12-10, root): Record P0.04 fetched font dependency: Vazirmatn v33.003 (`rastikerdar/vazirmatn`, OFL-1.1, 6 weights ~123 KB each, SHA-256 pinned in `scripts/fonts.json`, downloaded to gitignored `assets/fonts/` by `setup.sh`) — Persian caption font per C6/C8/P0.04 — none.
- R-06 (2026-12-10, root): (a) Package dependency direction enforces strictly lower tiers only (same-tier peer imports disallowed); (b) canonical CI command is `bash scripts/ci.sh` / `pnpm run ci` (bare `pnpm ci` is a built-in clean-install command in pnpm 12); (c) allow permissive `BlueOak-1.0.0` in `scripts/licences.allow.json` for dev-only transitive deps (`jackspeak`/`minimatch` via `@vitest/coverage-v8`) — keeps C6 copyleft-free while unblocking Vitest coverage — none.
- R-07 (2026-12-10, root): Pin `hyperframes@0.10.27` exact (Apache-2.0, `NOTICE` kept) as devDependency of `@cutroom/render` based on `plan/reviews/P005-hyperframes.md` A/B benchmark (`0.10.27` renders cleanly on Linux headless at 0.090 s/frame, 641 MB RSS vs 764 MB on `0.8.93`, 69.01 dB sparse-vs-dense seek PSNR vs 48.54 dB, passes real reel 02 stage `check` 8/8, and adds `--start`/`--end` range rendering) — follows D-08/P0.05 pin rule — bumping later is a one-line pin change.
- R-08 (2026-12-10, root): Accept Lane A rulings LA-1 (`PresetSchema` partial layer; resolved completeness enforced in P1.06/P1.11) and LA-2 (additive §3 shapes in P1.01), record dependency `zod@4.6.7` (MIT, ~7.5 MB, §3/§4 schema & JSON Schema source of truth), and early-merge P1.01 (`1835842`) into `integration` for R1 interface freeze (unblocking Lane B P2 overlap per `orchestration.md` §3) — keeps all lanes building against identical frozen stubs — frozen items change only by ruling from here.
- R-09 (2026-12-10, root): Accept Lane A ruling LA-3 (`time.ts` helper names & 441-line single-file scope), record devDependency `fast-check@4.11.0` (MIT, ~1.2 MB, property tests per D-10), and early-merge P1.02 + P1.03 into `integration` to unblock Lane B (`lane/p2-b`: P2.01, P2.03, P2.06–P2.10) in parallel — maximizes overnight throughput inside the 3-lead / 6-worker cap — none.
- R-10 (2026-12-10, root): Record dependency `yaml@2.9.1` (ISC, ~1.4 MB, CST YAML parsing per D-10) for P1.04/P1.05, and authorize Lane A to register Lane B's P2 finding codes (`CR-E2002`, `CR-E3001`, `CR-E3002`, `CR-E3003`, `CR-E3101`, `CR-E9101`, `CR-I3001`, `CR-W5101`) in `packages/core/src/findings/registry.ts` (regenerating `docs/findings/`) so `findings.test.ts` stays green across lanes — avoids cross-lane edits to `packages/core` — none.

## Dependency decisions (P0.03, 2026-12-10, OpenCode worker)

Root devDependencies added by task P0.03 (`quality.md` section 1 requires a line per dependency).
Sizes are the approximate installed size of the direct package (`du -shL`), shared transitive
dependencies excluded. All direct dependencies are MIT (constitution C6).

| Dependency | Version installed | Licence | Why | Approx. size |
|---|---|---|---|---|
| `eslint` | 10.16.0 | MIT | Lint engine for the flat config in `eslint.config.js` | 3.9 MB |
| `@eslint/js` | 10.0.1 | MIT | `js.configs.recommended` rules for plain `.js`/`.mjs` tooling files | 64 KB |
| `typescript-eslint` | 8.75.0 | MIT | `strictTypeChecked` + `stylisticTypeChecked` presets and the TS parser | 116 KB |
| `eslint-plugin-import-x` | 4.19.0 | MIT | `import-x/no-cycle` and `import-x/no-default-export` (`quality.md` section 1); chosen over `eslint-plugin-import` as the maintained fork | 2.6 MB |
| `prettier` | 3.10.2 | MIT | `format:check` gate in `scripts/ci.sh` | 12 MB |
| `@vitest/coverage-v8` | 3.2.7 | MIT | v8 coverage provider matching `vitest` 3.2.x, for the coverage floors of `testing.md` section 1 | 160 KB |
| `@types/node` | 22.20.7 | MIT | Node 22 type declarations required by strict TS for `process.env` in the Vitest configs and Node APIs in `scripts/test/direction.test.ts` | 2.6 MB |
| `commander` | 15.1.0 | MIT | CLI option and subcommand parsing for `@cutroom/cli` (P1.12) | 185 KB |

- **R-11 (2026-12-10, root, Phase P1 Gate & Lane B sync):**
  - Accepted Lane A rulings `LA-4` through `LA-10` (all R4-verified in `plan/reviews/lane-A-P1-1.md`).
  - Recorded `commander@15.1.0` (MIT, `@cutroom/cli` P1.12) in the dependency table above (`zod@4.6.7`, `fast-check@4.11.0`, `yaml@2.9.1` already recorded in R-08..R-10).
  - Accepted Lane B Ruling `LB-1`: accept `P2.10` `mattehq` `@real` verification against self-consistent 300-frame matte and defer reel-15 stored-alpha PSNR >= 40 dB check to `P4.08` (where `erode_px`/`feather_px` and cut-timeline mapping are wired).
  - Phase P1 Gate passed (`plan/reviews/P1-gate.md`); `main` fast-forwarded and tagged `phase-1`.

- **R-12 (2026-12-10, root, Phase P2 Gate — `soxr` scoped exception & Lane B rulings):**
  - **Scoped exception for `soxr` 1.2.0 (`LGPL-2.1-or-later`, native, statically linked):** pulled in through `clearvoice` → `librosa` for the optional `voiceenhance` tool and recorded by name in `scripts/licences.allow.json` `packageLicences`. C6 bans LGPL-linked native code. Accepted as a scoped exception because it runs only in the `voiceenhance` tool's own `uv` environment as a separate process, unmodified and never vendored or redistributed. Flagged for Sina in the morning report; if he rejects it, replace `clearvoice`'s resampling path or drop `voiceenhance`.
  - Accepted Lane B Ruling `LB-2`: use direct `transformers` wav2vec2 CTC backend for `py/tools/align` (replacing `whisperx` 3.8.6 which conflicted on `torch~=2.8` / `huggingface-hub<1.0`) with >=99% words within 20 ms on reel 15 `@real`.
  - Recorded P2.07/P2.08/P2.10/P2.11 finding codes in `packages/core/src/findings/registry.ts` and regenerated `docs/findings/`, and recorded per-package Python ML stack licences in `scripts/licences.allow.json` (`BiRefNet-matting` MIT, `SAM 2.1` Apache-2.0, `Video Depth Anything Small` Apache-2.0; RVM GPL-3.0 excluded per C6).
  - Bridge memory cap (`packages/bridge/src/spawn.ts`) prefers `systemd-run --user --scope` (resident `MemoryMax`) over `prlimit --as` because virtual address-space caps break PyTorch allocations; tool failures surface their finding detail or redacted stderr tail under `CR-E2001`/`CR-E2002`.
  - Phase P2 Gate passed (`plan/reviews/P2-gate.md`); `main` fast-forwarded and tagged `phase-2`.
  - **Orchestration update (Sina, 2026-12-10):** Root (`gemini-4-neon-medium`) drives each task directly via headless Muse Ember workers and reviewers (`ember/cr_task.py`) with no agy/Claude lead panes; after every phase gate, all phase lane branches are merged into `integration` and fast-forwarded to `main`.
- R-13 (2026-12-10, root, via P3.01 review round 2): Accept `pinFrames` (per-side operator-settled edge frames on a `cut-plan` segment) as the encoding for a decided edge the single preset noise floor cannot reproduce (PAIX7174 in, PXHH0466 out in Siavash story 01); a pinned edge replaces the measured edge on its side, stays gated by `expect`/`expectFrames`, and is reported with `inPinned`/`outPinned` and a null onset/offset so it never reads as measured speech — the settled edges must be reachable without silently changing the measurement rule, and PLAN.md leaves edge decisions to the main model — until P3.08 emits pins (and `expect` ranges) from the edit spec, the settled-edge reproduction is reachable only from hand-built planner params, as recorded in the `TODO(P3.08)` at `packages/nodes/src/cut-plan.ts`.
- R-14 (2026-12-11, P3.08 fix-round worker, for root acceptance): Defer three P3.08 items and record the architecture section 5 change the fix round already made. (a) `pinFrames` emission from the edit spec (R-13) is deferred to P3.09 under `TODO(#P3.09|lane-b)` at `packages/nodes/src/cut-plan.ts` (the same-id TODOs in `packages/core/src/compile.ts` cover the port rewire in (c), not pin emission): the edit schema has no pin field yet, so emitting pins needs a schema ruling beyond P3.08's **Files**; the compiler already emits per-segment `sourcePath` and `expect` ranges. (b) The P3.08 Done-when evidence `cutroom run examples/story-min` passing Studio `export_qa.py` through the bridge, and RW-7, is deferred to P3.09 run wiring and the P3 gate (`testing.md` section 7): no `run` command exists before P3.09, RW-7 Siavash footage is absent per `fixtures.manifest.yaml` (the reel-15 fallback story cut also needs run wiring), and the synthetic story pipeline test pins the same dimensions, frame count, loudness and true-peak gates locally in the interim. (c) The frozen section 5 node list gains `audio-chain` and `encode-final`; stories finish with `audio-chain` then `encode-final`, while reels keep the `mix`/`loudness`/`encode` tail until the P6 reel encode work splits the finishes deliberately — P3.09 owns run wiring and the compiler multi-input rewire, and P3.08's **Files** name nodes and the story shape only — settled-edge reproduction from `edit.yaml` and real-footage story proof slip one task while the synthetic evidence rests on local stand-ins, not the bridge tool.
- R-15 (2026-12-11, P3.08 fix-round worker, for root acceptance): Supersede R-14's open acceptance with named owners, and record the expanded file lists this fix round needed — root acceptance is still required before any item below counts as ruled. (a) Done-when deferral: `cutroom run` is P3.09's (`packages/cli/src/commands/run.ts` already in its **Files**); the interim Python `export_qa` bridge tool is assigned to P3.09 with **Files** expanded to `py/tools/export-qa/**` and `packages/nodes/src/export-qa.ts` (P6.06 later replaces it with the TypeScript port); RW-7 runs at the P3 gate when its footage or the reel-15 fallback exists. (b) Frozen section 5: accept `audio-chain`/`encode-final` in the node list and the story/reel finish split (stories `audio-chain` → `encode-final`, reels keep `mix`/`loudness`/`encode` until P6). (c) Compiler multi-input rewire: P3.09 owns it with **Files** expanded to `packages/core/src/compile.ts`, `packages/nodes/src/{audio-chain,encode-final,punch,cut-plan}.ts`; the node-side half landed in this fix round (audio-chain derives spans from the measured timeline input, punch normalizes branch SAR), so the rewire is port wiring plus params, not new node behaviour. (d) Story-path node ownership, corrected: the libass `captions` node that must produce the `captionsAss` asset `encode-final` burns is assigned to P3.09 with **Files** expanded to `packages/nodes/src/captions.ts` (it wraps the P3.05 ASS generator in `@cutroom/text`); `compose-layers` is assigned to P5.04 with **Files** expanded to `packages/nodes/src/compose-layers.ts` beside its generator in `packages/graphics/src/generate.ts`; `render-layer` stays P5.09's and `composite` stays P6.01's (both already in their **Files**). The compiler now skips the compose chain for non-hyperframes engines instead of planning kinds that stop `CR-E4401` before the audio chain; a compiled hyperframes story stays planned-only until P5.04/P5.09/P6.01 land. (e) Expanded P3.08 file list for root acceptance, complete against the branch diff: `packages/core/src/compile.ts`, `packages/core/src/compile/reel.ts`, `packages/core/src/index.ts`, CLI `lint.ts`/`plan.ts` commands, `packages/media/src/filters/audio.ts`, `packages/media/src/filters/video.ts` (the `setsar` filter), both media index files, `packages/nodes/src/punch.ts` (SAR fix and doc fixes), `packages/nodes/src/index.ts`, comment-only edits in `packages/nodes/src/cut-plan.ts` and `packages/nodes/src/internal/media-helpers.ts`, and `plan/architecture.md`, `plan/decisions.md`, `plan/tasks/P3.md`, `plan/tasks/P5.md` — each extra is a fix a review round required, not scope the task chose.
