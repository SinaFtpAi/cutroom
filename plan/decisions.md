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

## Factory redesign (2026-12-12, with Sina; design in `factory.md`)
- D-15 (2026-12-12, Sina): Cutroom becomes a 24/7 editing factory on a company server: upload starts the line,
  agents draft every station, people approve — Sina wants to shoot and have the rest handled — the engine phases
  P0 to P6 are unchanged; P7 onward is redesigned (D-27).
- D-16 (2026-12-12, Sina): A person approves every station in one web app, with notes on time ranges and small
  direct changes (constitution C13) — keeps Sina's control while removing technical work — more approval clicks
  than full automation; auto-approve stays a later per-station switch.
- D-17 (2026-12-12, Sina; superseded by D-33): Studio holds only data (formats with presets, playbooks and golden sets; one folder per
  reel, story or video); every tool and all technical work moves to Cutroom — one engine, one source of knowledge per
  format — Studio's `system/` tools retire after P14 (D-11 holds: media sync stays Studio's).
- D-18 (2026-12-12, Sina and Claude; hosting changed by D-34): The server's database is PostgreSQL 17, not SQLite — many agent and render
  workers write at once, the queue needs `FOR UPDATE SKIP LOCKED`, and the company already runs Postgres; the
  standalone CLI stays files-only (`.cutroom/*.jsonl`) and syncs to the server — one more service to run and back up.
- D-19 (2026-12-12, Claude): Job queues are Postgres tables claimed with `FOR UPDATE SKIP LOCKED`; no Redis, no
  queue library — fewer dependencies and one place for state — retries, schedules and leases are ours to test
  (P9.04).
- D-20 (2026-12-12, Claude): Server stack: Fastify with a zod type provider, Kysely on `pg` with forward-only
  migrations, Server-Sent Events for live updates, tus resumable uploads (`@tus/server`), React with Vite for the
  app; each pinned with a dependency line when its task adds it — mainstream, permissive, well known to every model —
  a swap later touches one package.
- D-21 (2026-12-12, Sina): CPU first: the server may have no GPU, so every tool gets an efficient CPU engine and
  `cutroom bench` picks each tool's default on the real server (`factory.md` §8, constitution C9) — Studio lost its
  GPU on 2026-12-10 — a GPU added later only speeds things up. RVM is banned (GPL-3.0); MODNet waits for a verified
  licence.
- D-22 (2026-12-12, Sina): Two improvement loops stored in the server's Postgres: a taste loop (feedback events,
  learning proposals with replay tests, Sina's yes, Studio commit) and an engine loop (fingerprinted issues, weekly
  audit, fix only with a regression test), modelled on agent-kit's lessons loop (constitution C14, C15) — the factory
  must learn without being told twice — proposals cost agent usage, budgeted per format.
- D-23 (2026-12-12, Sina): Agents run on the server 24/7 through a runner with CLI adapters, a provider ladder per
  role, budgets, and a sandbox whose only output is a changed spec — the factory must not need a person to start
  work — provider CLIs change; adapters isolate that.
- D-24 (2026-12-12, Claude): A vision-model judge scores drafts against each format's rubric and never approves; its
  agreement with Sina's decisions is measured — catches bad drafts before they cost Sina time — a weak judge only
  adds a revision round.
- D-25 (2026-12-12, Sina): A `youtube` edit kind (long-form, 16:9, chapters, thumbnail) is built in P14 — Studio will
  hold YouTube videos as well — none for reels and stories.
- D-26 (2026-12-12, Sina): Publishing through the Meta Graph API, trial reels and post metrics come later; only the
  `publish` station slot, the `PublishTarget` interface and the `publications` and `post_metrics` tables are
  reserved now — keep the design open without building it — none.
- D-27 (2026-12-12, Sina and Claude): Phases after P6: P7 CLI surfaces and issue capture; P8 CPU-first engines; P9
  server and database; P10 the app; P11 knowledge (skills and docs, was P8; Studio workspace, presets and the
  migration of reels 10 to 15, was P9.01 to P9.03; plus playbooks, golden sets, station skills and the judge rubric);
  P12 agents on the server; P13 learning and quality; P14 factory acceptance (YouTube kind, server bench and staging,
  soak, factory acceptance test, final system test and wrap-up, was P9.04 and P9.05). Old P7.02 and P7.03 (preview,
  review page) move into P10 as stations of the app; P7.04 gains edit-scoped MCP; `preview/` becomes `app/`. Feature
  ids keep their numbers — the skills and the station agents need the server and the app to exist first — the old P8
  and P9 work starts later than planned.
- D-28 (2026-12-12, Claude): A new lane F (factory: `server`, `db`, `agents`, `learn`) builds P9, P12 and P13; lane E
  builds the app (P10) and knowledge (P11); lane B builds the CPU engines (P8) — the work is too large for lane E
  alone and touches new packages only — one more lead at a time within the 3-lead cap.
- D-29 (2026-12-12, Claude; scoped by D-42): The app's interface is Persian and right to left first (constitution C8), follows the
  company UI standard in agent-kit's `anahai-ui-design` skill (tokens, RTL, states, accessibility), and keeps
  developer text English — the creators who approve are Persian speakers — none.

- D-30 (2026-12-12, Sina): Many operators work at once on several projects; projects carry priority, members and
  roles, and one scheduler runs every job from Postgres pools (`heavy`, `render`, `light`, `agent`) by priority,
  deadline and fair share, with leases, ETAs and per-person inboxes (`factory.md` §4a) — the engine, not people,
  handles timing and the queue — scheduler and lock logic need careful tests (P9.04, P9.11, the soak test).
- D-31 (2026-12-12, Claude; superseded by D-39): The app is built only after Sina approves a clickable mock (P10.00), which can be made
  as soon as this plan merges, long before P10 — the app is where Sina's factory time goes — P10 parks if the
  mock is not approved when it starts.
- D-32 (2026-12-12, Sina): Live progress everywhere (per node, per render layer, per station, the queue, uploads),
  all inside the Studio web app, which Sina opens in the Claude Code app's built-in browser pane; no Claude Code
  add-on is built. `cutroom mcp --server` gives the Claude agent read and note tools and no approve tool
  (`factory.md` §3.3, §4c) — Sina works from Claude Code all day and wants one app — every page must fit the pane's
  narrow width.

- D-33 (2026-12-12, Sina; split by D-40: the app and versions are Cutroom's, the instance is Studio's): Studio becomes the app with its database instead of a git repo: projects, formats
  (presets, playbooks, golden sets) and every reel, story and video live in Cutroom's database as versioned rows,
  edited through Studio's interface; the old Studio repo is imported once and archived read-only; a nightly export
  writes everything as plain files (`factory.md` §2) — easier to run long term and to add projects with a proper
  interface — git's free history is replaced by version rows and the export, which P9 must test.
- D-34 (2026-12-12, Sina; generic by D-40: Cutroom supports any external or bundled PostgreSQL, Studio uses the central one): Cutroom uses its own database on the company's central PostgreSQL instance, which many
  services share; nothing is installed on the server for it; a migrator role owns the schema and an app role reads
  and writes; Cutroom keeps to a fixed connection budget with one pool per process; `LISTEN/NOTIFY` uses one direct
  connection, or the event stream falls back to polling the event table if only a transaction pooler is available —
  one shared instance to operate — Cutroom must never be the service that exhausts its connections.
- D-35 (2026-12-12, Sina; generic by D-40: the slice and back-off are Cutroom features, the sizes are Studio's): The factory server (80 vCPU, 128 GB RAM) is shared with other services and developer
  platforms: every Cutroom process runs in `cutroom.slice` with CPU, memory and IO limits (proposed 24 vCPU and 48 GB
  by day, 48 and 80 GB at night, agreed with the server's operators); pools are sized from the slice; the scheduler
  stops claiming heavy and background work while host pressure (PSI) is high; heavy background work runs at night
  (`factory.md` §4a) — other teams must not feel Cutroom — slower renders on busy days.
- D-36 (2026-12-12, Sina): Studio's buttons and a command box on every page drive agents that do the work; small
  exact actions (approve, take, caption word, cut nudge, priority) run at once; all of them call one action registry
  shared with the CLI and MCP, so an agent can do whatever a person can except approve a station or decide a
  proposal (`factory.md` §4b) — full agent support with a real interface — every action needs a schema and a test.
- D-37 (2026-12-12, Sina): A small change re-renders only what it touches: graph cache, changed caption frames only,
  and a final assembled from cached closed-GOP video chunks joined without re-encoding, with audio encoded once for
  the whole timeline; seams are tested against a whole render (`factory.md` §8, F-97) — a caption typo must cost
  seconds — a few percent larger files from forced keyframes.
- D-38 (2026-12-12, Sina): Sina's minutes per reel have no fixed target: lower is better, measured against the old
  way for the same format, tracked weekly on the dashboard (`testing.md` §9 A3) — the factory is judged by the trend
  — none.
- D-39 (2026-12-12, Sina): The app is designed and built without waiting for a mock approval, with the
  `ui-ux-pro-max` skill for design choices and the interaction patterns of the best fast review and editing tools
  (frame-accurate notes on a timeline, keyboard-first, instant optimistic updates, virtualised lists); Sina reviews
  it after it is built and asks for changes (P10.00 becomes a design spec, P10.13 is the review round) — speed over a
  gate — a round of changes after the build.

- D-40 (2026-12-12, Sina): Cutroom is generic and public-ready; Studio is a separate instance repo. Cutroom holds
  the engine, server, app, agents, learning loops, extension points and self-hosting, with no person, company, host,
  database instance, storage provider, private path or fixed language in its code, blocks, base presets, examples,
  skills, docs or defaults (constitution C17); Studio holds the company's config, theme, extensions, formats, content
  import and server setup (`studio.md`) — Sina may publish Cutroom and it must be easy for others — some work built
  in P0 to P6 with company specifics (Sina's series blocks, the old-Studio migrate format, the dash rule, the shared
  GPU lock path) is moved straight into the Studio repo (branch `cutroom/handover`, not pushed) or made configurable
  by P14.08. From here on "Studio" means the company instance; the web
  app is "the Cutroom app" (D-32, D-33 and D-36 call it Studio).
- D-41 (2026-12-12, Sina): Order: Cutroom P7 to P14 is finished and tagged `v1.0.0` first; only then does Studio's
  S1 to S4 run (instance repo, content, server setup, Sina's own testing, then the operators) — Cutroom is never
  shaped around one company, and Sina tests on the server before the operators see it — Studio's real-shoot
  feedback arrives later and becomes generic Cutroom issues or Studio tasks.
- D-42 (2026-12-12, Claude): The app ships translated into English and Persian with RTL layout and a theme system;
  English is the default for a new instance and Studio sets Persian; company design tokens are a theme, not the base
  design — usable by others, first-class for Persian — two languages to keep in step (a missing translation key
  fails CI).
- D-43 (2026-12-12, Claude): Extension points are typed interfaces in `packages/core/src/extensions/` loaded from an
  instance's config: storage backends (local disk built in; S3-compatible in Cutroom as generic), auth providers
  (local accounts built in), agent adapters, importers, themes, block packs and, later, publish targets; an instance
  repo ships its extensions as packages — company code never enters Cutroom — every interface needs a contract test
  and a sample extension.

- D-44 (2026-12-13, Sina): Structure is guarded (constitution C18): a structure map, enforced boundaries, size
  budgets, dead-code checks, versioned public surfaces and ADRs, checked on every commit from P7.11 on, in Cutroom and
  in Studio — the structure must stay organised and scalable for years — growth adds homes, never stretches old
  ones; a structural shortcut is parked, not merged.

- D-45 (2026-12-13, Sina): Cutroom ships one connected, agent-agnostic skill pack (open Agent Skills format): an
  entry skill that routes, a link graph with no orphans, references generated from the code with a drift check, a
  one-command installer for every major agent CLI and over MCP, and evals with fresh agents on several CLIs as a
  release baseline — any agent must be able to use Cutroom at its best without reading the source — skills are kept
  current in the same commit as the code they teach.
- D-46 (2026-12-13, Sina): Nothing HyperFrames or the old Studio tools can do is lost: `parity.md` lists every
  capability with its Cutroom home or a reason Sina accepted; blocks are plain HyperFrames compositions with native
  variables and any runtime; a parity suite runs from P5 on — Cutroom adds structure on top of HyperFrames, it never
  narrows it — gaps found (registry search and components, block audio and media, `check`, telemetry off, sound
  sourcing and credits, finishing treatments, reference and B-roll tools, said-versus-script, clip finder) got tasks;
  `tts` and website `capture` are used directly by block authors with source records (D-47 review).

- D-47 (2026-12-13, Sina): Cutroom uses the latest stable HyperFrames: P5.00 moves the pin from 0.10.27 (R-07) to
  0.10.40 before any graphics work; afterwards at every phase gate the root runs `hyperframes upgrade --check --json`
  and, when a newer stable exists, a lane D task moves the exact pin with the P5.00 steps (measurements, goldens,
  release notes into `parity.md`, ADR); a version that fails stays unpinned with a ruling — newest features and
  fixes without surprise breakage — every HyperFrames command and capability is listed in `parity.md` and taught by
  the generated `hyperframes-features.md`, and CI fails when the pinned CLI has a command with no row.
- D-48 (2026-12-17, Sina): Bring all project bookkeeping up to date after the active P14 runs finish: rewrite
  `plan/STATUS.md` to the verified state, tag every phase that passes its gate (`phase-4` through `phase-14`, running
  any unrun gate or recording why it cannot run), fast-forward `main` to the last gated point, and update `STATUS.md`
  after every merge as `orchestration.md` requires.
- D-49 (2026-12-17, Sina): No source file may exceed about 1,000 lines. Split the oversized source files by
  responsibility (`packages/core/src/compile.ts`, `packages/qa/src/review-notes.ts`, `packages/cli/src/commands/check.ts`,
  `packages/graphics/src/registry.ts`, `packages/server/src/app/build-app.ts`, and any other file above the limit)
  without changing behavior, keep all tests green, and enforce the size limit in lint or CI (`pnpm structure`, C17, C18).
- D-50 (2026-12-17, Sina): Every advertised configuration key (`deploy/*.example.yaml`, preset schemas, `CUTROOM_*`
  environment variables, and docs) must be read by code and covered by a test, or removed from the examples and docs.
  Add an automated test that fails when an example config holds a key no code reads (covering `machine.gpu_lock`,
  `CUTROOM_FONTS_DIR` in check and doctor, and `banDashes` in the app).
- D-51 (2026-12-17, Sina): Keep core generic. Move Siavash and Studio constants and "Studio build.py" provenance out of
  `packages/*/src` (for example `STORY_VOICE_HIGHPASS_HZ` in `compile.ts`) into presets or Studio extensions; core keeps
  only generic defaults (C17).
- D-52 (2026-12-17, Sina): Reduce Python `type: ignore` suppressions (124 baseline on 2026-12-17) by fixing underlying
  types wherever possible and requiring an explicit reason comment on every remaining suppression.
- D-53 (2026-12-17, Sina): Cutroom runs one engine in two modes: **local mode** (`cutroom serve --local` and plain CLI:
  single operator, no login, no database, files under the workspace, local GPU when present, same web app and stations,
  default for fresh installs) and **server mode** (`factory.md`: PostgreSQL, scheduler, multiple operators, login). Only
  the storage and auth layers differ behind one interface in `packages/db` and `packages/server`. Add a dependency test
  enforcing that `core`, `nodes`, `media`, `render`, `graphics`, `text` and `schema` never import `server` or `db`, and
  update `factory.md`, `architecture.md` and setup docs.
- D-54 (2026-12-17, Sina): After endgame steps 1-7 (D-48 through D-53) are pushed and CI is green on `integration`,
  notify the independent review pane (`w1:pCB`) with the verified SHA and pause new feature work while it runs its
  fresh-reviewer loop (up to 10 rounds) and pushes confirmed fixes to `integration`.
- D-55 (2026-12-17, Sina): After the independent review loop closes, run an end-to-end real-world edit of Reel 16
  (`16-snapp-driver`, unposted) through Cutroom only (spec, preset, `cutroom` commands, web app, Openverse music, no
  hand-written build script), using only Sina's saved take choices from the newest `reel-16-edit`/`reel-16-v6` worktree
  and a line-by-line EDL with frame inspection. Fix every engine friction in Cutroom (not the reel) until the render in
  `studio/creators/sina/reels/16-snapp-driver/renders/` (never overwriting an existing file) is good, then report the
  render path and engine fixes to `w1:pCB`.
- D-56 (2026-12-17, Sina): After Reel 16 passes, run the independent UI review in `w1:pCB` against the kit UI skills,
  fix every confirmed UI finding, push to `integration`, and update the task records. Production machines and databases
  remain untouched (C16), and Studio tasks stay deferred until Cutroom v1.0.0.
- D-57 (2026-12-17, Sina): Rename Cutroom to **Cutwright** in one mechanical step (step 7b, after local mode `P15.06`
  and before the `w1:pCB` review loop `P15.07`), because another open-source AI video editor is already named CUTROOM
  (`VanoPeradze/cutroom`) and CuttingRoom is a commercial cloud editor, while `cutwright` is free on npm, PyPI, GitHub,
  `cutwright.dev`, and `cutwright.io`. Rename `@cutroom/*` -> `@cutwright/*`, `cutroom` CLI -> `cutwright`,
  `CUTROOM_*` -> `CUTWRIGHT_*` (keeping deprecated `CUTROOM_*` aliases with a warning), `cutroom_py` -> `cutwright_py`,
  `cutroom-*` skills -> `cutwright-*`, docs, plan, schemas, finding docs, cache/lock paths, and web app title. Keep
  stable `CR-E` error codes unchanged. Leave the GitHub repo name, agent-kit product file, and worktree paths unchanged
  until after v1.0.0. After the rename, `grep -ri cutroom` matches only this decision record and the alias code.
- D-58 (2026-12-17, Sina): After the UI review (`D-56`) completes, Claude (`w1:pCB`) builds the public GitHub page for
  Cutwright (logo, real demos including Reel 16, and docs), with root supporting demo renders when asked.

## Later (not in this build)
- A Cutroom voiceover node (beyond HyperFrames `tts` in blocks); public release and the choice of Cutroom's own licence (all dependencies already permissive, C6); dubbing,
  translation, eye contact; desktop GUI; Windows-native rendering; a native Rust core for
  simple stories; Meta Graph API publishing, trial reels and post metrics (D-26); auto-approve per station (C13).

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
| `kysely` | 0.29.9 | MIT | Typed query builder for `@cutroom/db` (architecture section 1, D-18, D-19); table types in `packages/db/src/schema.ts` (R-21) | 3.6 MB |
| `pg` | 8.23.1 | MIT | PostgreSQL driver for `@cutroom/db` (architecture section 1, D-18, D-19); transitive `pg-*`, `postgres-*`, `pgpass` and `split2` are MIT or ISC | 164 KB |
| `@types/pg` | 8.23.1 | MIT | Type declarations for `pg` (devDependency of `@cutroom/db`) | 44 KB |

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
- R-15 (2026-12-11, P3.08 fix-round worker; accepted 2026-12-13, root, Phase P3 Gate): Supersede R-14's open acceptance with named owners, and record the expanded file lists this fix round needed. (a) Done-when deferral: `cutroom run` is P3.09's (`packages/cli/src/commands/run.ts` already in its **Files**); the interim Python `export_qa` bridge tool is assigned to P3.09 with **Files** expanded to `py/tools/export-qa/**` and `packages/nodes/src/export-qa.ts` (P6.06 later replaces it with the TypeScript port); RW-7 runs at the P3 gate when its footage or the reel-15 fallback exists. (b) Frozen section 5: accept `audio-chain`/`encode-final` in the node list and the story/reel finish split (stories `audio-chain` → `encode-final`, reels keep `mix`/`loudness`/`encode` until P6). (c) Compiler multi-input rewire: P3.09 owns it with **Files** expanded to `packages/core/src/compile.ts`, `packages/nodes/src/{audio-chain,encode-final,punch,cut-plan}.ts`; the node-side half landed in this fix round (audio-chain derives spans from the measured timeline input, punch normalizes branch SAR), so the rewire is port wiring plus params, not new node behaviour. (d) Story-path node ownership, corrected: the libass `captions` node that must produce the `captionsAss` asset `encode-final` burns is assigned to P3.09 with **Files** expanded to `packages/nodes/src/captions.ts` (it wraps the P3.05 ASS generator in `@cutroom/text`); `compose-layers` is assigned to P5.04 with **Files** expanded to `packages/nodes/src/compose-layers.ts` beside its generator in `packages/graphics/src/generate.ts`; `render-layer` stays P5.09's and `composite` stays P6.01's (both already in their **Files**). The compiler now skips the compose chain for non-hyperframes engines instead of planning kinds that stop `CR-E4401` before the audio chain; a compiled hyperframes story stays planned-only until P5.04/P5.09/P6.01 land. (e) Expanded P3.08 file list for root acceptance, complete against the branch diff: `packages/core/src/compile.ts`, `packages/core/src/compile/reel.ts`, `packages/core/src/index.ts`, CLI `lint.ts`/`plan.ts` commands, `packages/media/src/filters/audio.ts`, `packages/media/src/filters/video.ts` (the `setsar` filter), both media index files, `packages/nodes/src/punch.ts` (SAR fix and doc fixes), `packages/nodes/src/index.ts`, comment-only edits in `packages/nodes/src/cut-plan.ts` and `packages/nodes/src/internal/media-helpers.ts`, and `plan/architecture.md`, `plan/decisions.md`, `plan/tasks/P3.md`, `plan/tasks/P5.md` — each extra is a fix a review round required, not scope the task chose.
- **R-16 (2026-12-13, root, Phase P3 Gate — P3.09 expanded scope & Codex fixes):**
  - Accepted R-15 (above): `audio-chain`/`encode-final` enter the frozen architecture section 5 node list; stories finish `audio-chain` → `encode-final`, reels keep `mix`/`loudness`/`encode` until P6; P3.09 owns run wiring, the compiler multi-input rewire, the libass `captions` node and the interim Python `export_qa` bridge (P6.06 replaces it with the TypeScript port); `compose-layers` is P5.04's (`packages/nodes/src/compose-layers.ts` beside its generator in `packages/graphics/src/generate.ts`), `render-layer` stays P5.09's and `composite` stays P6.01's. P3.08's expanded file list in R-15 (e) is accepted as the complete list for that task.
  - Accepted the expanded P3.09 file and wiring scope landed in `lane/p3-a`: CLI `new`/`run`/`render`/`stills` commands and templates; `packages/core/src/{compile,executor,graph,cache,runstate,findings,plain-record}.ts` (compiler multi-input rewire with per-source fan-in preserved, cache-key rate and param-file hashing, findings replay on run-state reuse and cache hit, `preservePreviousRecords` slice handling, safe filesystem names for node ids); `packages/bridge/src/{runner,spawn}.ts` (repo-root default cwd derived from the runner file, process-group termination shared with the P2 fixes including the wait for the group to empty); `packages/nodes/src/{captions,export-qa,cut-reel}.ts` plus private bridge staging under `tmpDir` via `bridge-helpers.ts`; `py/tools/export-qa/**`; finding codes `CR-E7000` to `CR-E7005`, `CR-I4307`, `CR-W4308` and `CR-W4309` with their docs pages; and the gate review recorded as `plan/reviews/R5b-lane-A-P3-codex.md`.
  - Accepted all 14 Codex findings in `plan/reviews/R5b-lane-A-P3-codex.md` as fixed in `3555d70` on `lane/p3-a`, preserved through this gate merge together with the P1, P2, P3-b and P3-c codex fixes (cache-key rate normalization, param-file hashing, process-group and output-bound handling in the bridge spawn helper, and the P3-b story fixes).
  - R-17 to R-19 are reserved for the P4/P5 gate merges (recorded below).
- **R-17 (2026-12-14, root, `lane/p4-b` merge into `integration` — P4.05 Grade; ratifies the P4.05 worker's lane-labelled "Proposal R-13", renumbered to avoid the collision with R-13 above; ledger B `3b88da3` cites it as "R-16 ratified"):** Confirmed as written by the worker, so (a)-(c) below are ratified and the amended P4.05 Done-when in `plan/tasks/P4.md` is no longer provisional. Original worker text follows for the record: Recorded by the P4.05 worker under its dispatch permission and labelled "root" in error in the round-4 commit; corrected on review (round 5, finding 1). The root must confirm, correct or reject (a)-(c) as a genuine ruling before merge (`plan/orchestration.md` sections 5-6 make this file and task-file Done-when edits root-only, with leads proposing in the ledger). Until the root confirms, (a)-(c) are proposals and the amended Done-when in `plan/tasks/P4.md` is provisional, not ratified:
  - **(a) Reel 11/RW-3 skin range recalibrated, not repointed:** no Apple Log source for reel 11 exists on the GPU PC (`YEID8520.MOV` is bt709 SDR terrace shade, sha256-verified against the manifest), and its shipped face grades to 0.21 to 0.27 luma, below the 0.35 floor P4.05 invented before measuring any real footage. The grade node's default skin-luma floor therefore drops 0.35 to 0.15 in the TS schema, the Python model, the compiler mirror and the bridge contract mirror together, and the P4.05 Done-when reel-11 clause is met by asserting the face inside 0.15 to 0.75 with no broad highlight clipped and no `CR-W3401` — a preset can still tighten the floor per creator — cost if wrong: a genuinely too-dark shaded face passes silently instead of warning.
  - **(b) Reel 15 PSNR 38 dB acceptance deferred from P4.05 to P4.07 (LB-1 style):** the stored base is matte-split and camera-warped, which only P4.07's base render replicates and whose Done-when already requires PSNR 38 dB on 12 frames; at the grade layer the comparison floors at about 26.7 dB from resampling alone. P4.05 keeps a labelled 24 dB interim diagnostic meanwhile — cost if wrong: a grade-layer regression landing between 24 dB and 38 dB goes uncaught until P4.07.
  - **(c) P4.05 scope expansions proposed for legitimisation:** `NodeKind.optionalInputs` (architecture section 4), the additive optional preset `grade:` keys (section 3.2; the preset file version stays 1 because every version-1 preset remains valid with unchanged meaning, following the LA-2/R-08 additive-shapes precedent, and `schemas/preset.schema.json` is regenerated), direct registration of `CR-E3401`, `CR-E3402`, `CR-E3403`, `CR-W3401`, `CR-W3402` with regenerated `docs/findings/`, and the `compile.ts`/`executor.ts`/bridge-contract/voice-node wiring they required. Reverting any of these now breaks the grade node's optional matte port, the per-preset look pass-through and the findings registry tests — cost if wrong: frozen interfaces moved without a gate-owned change process, so later lanes must treat these shapes as settled. The merge also keys every cache input by port (`CacheKeyInput.inputs: PortInputHash[]`, so the same content on another optional socket never shares a cache identity), with the kind-supplied `cacheInputHashes` and human-gate file hashes from P3.09 kept apart in `CacheKeyInput.extraInputs`.
- **R-18 (2026-12-14, root, `lane/p4-d` merge into `integration` — P4.01 Take matching and P4.02 Picks gate and app; ledger D `3ad6255` cites it as "R-17 ratified"):**
  - Accepted `NodeKind.humanGateFile` as P4.02 needs it; the merged contract is integration's (P3.09) `humanGateFile?(params): string | undefined`, under which the executor hashes the gate file into the gate's cache key and stops only while the file is missing. P4.02's stricter rules are kept on top: a human gate never serves from the result cache and its action is never published.
  - Accepted the `@playwright/test` devDependency in `packages/takes` (Apache-2.0) for the picks app end-to-end check, with `setup.sh` installing its Chromium.
  - Renumbered P4.02's picks-server port-in-use code from `CR-E4307` to `CR-E4308` (`PICKS_PORT_IN_USE_CODE` in `packages/takes/src/finding.ts`, its tests, the registry and `docs/findings/`), because `CR-E4307` is integration's `EXECUTOR_PARAMS_INVALID_CODE`. Codes are never reused, so no `CR-E4307` port-in-use finding exists outside the lane branch.
  - `lint` validates `script.yaml` against P4.01's canonical `ScriptFileSchema` and Persian-lints every line text and split-part text at its own key path, keeping both the P4.01 and the P3 lint rules.
- **R-19 (2026-12-14, root, `lane/p5-c` merge into `integration` — P5.11 starter set; ratifies lane ruling LC-1 of 2026-12-12 in ledger C, commit `3eee052`):** P5.11 delivers 20 authored vertical starter blocks under `blocks/starter/**`, not registry installs; `cutroom blocks add` stays the registry path into `blocks/registry/<name>/`. The scope waiver for `NOTICE`, `packages/graphics/test/starter-*.ts`, `packages/cli/test/blocks.test.ts` and `blocks/starter/**` is accepted, `plan/tasks/P5.md` P5.11 is amended to match, and the golden stills stay pinned by SHA-256 as an interim check until the P5.05/P5.07 frame comparator lands — cost if wrong: a byte-level pin fails on harmless encoder changes until the comparator replaces it.
- **R-20 (2026-12-14, root, P6.02 Music and beat grid):** P6.02 adopts the measured reel 06 beat period `0.39474 s` (151.998 BPM, beat 0 at `0.815 s`, kit fit residual under 21 ms) recorded in the kit's `edit/music.py:16` as its acceptance value: the `@real` check holds the fitted period within 1 ms of it. This supersedes the old `0.48004 s` estimate in `plan/tasks/P6.md` P6.02 and `plan/spec.md` F-51, which no measurement of the track supports. Synthetic tests may still use a 0.48004 s click train as a generic fit case — cost if wrong: none for other tracks, because the fit is measured per track and only this acceptance number changes.
- **R-21 (2026-12-14, root, contract freeze `t/contract-freeze` before the P9 to P14 swarm):** Trunk-based swarm merge train on `integration`.
  - Task branches `t/<task-id>` branch from `integration` and merge back into it one at a time, each merge green on `COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh`; lane branches are optional for a swarm. `main` still moves only on a passed phase gate, fast-forwarded from `integration` and tagged `phase-N`.
  - The contract freeze commit lands the shapes the parallel lanes build against, so no lane edits another lane's contract: the factory packages `db`, `server`, `agents`, `learn`, `app` (renamed from the empty `preview` stub, D-27) and `extension-api`, wired into the ESLint direction rule and `scripts/test/direction.test.ts`; the station, note, actor and project vocabulary in `@cutroom/schema`; the `architecture.md` section 11 DDL as `packages/db/migrations/0001` to `0003` with Kysely table types; the station state machine in `@cutroom/server` (`contracts/stations.ts`); the agent runner contract of section 14 and the extension points of section 19 in `@cutroom/core` (`src/extensions/`), re-exported by `@cutroom/agents` (`src/adapter.ts`) and `@cutroom/extension-api`; and the finding code `CR-E9301` of section 14. `@cutroom/db` adds `kysely` and `pg` (MIT, with `@types/pg` for development), recorded in the dependency table above.
  - Hot shared files (`packages/core/src/findings/registry.ts`, `packages/nodes/src/index.ts`, `packages/cli/src/commands.ts`) carry one commented anchor block per phase (P4 to P14) with that phase's reserved finding-code ranges; a lane adds lines only inside its own phase's block, so parallel merges touch disjoint lines. Changing a frozen contract needs a ruling here.
  - Unbuilt server route handlers raise `CR-E0001` (`NOT_IMPLEMENTED_CODE`), not `CR-E9001` as `plan/tasks/P9.md` P9.03 says, because `CR-E9001` is the doctor's missing-tool code and codes are never reused (R-18).
  - Cost if wrong: a contract a lane needs to change costs a ruling and a rebase of every lane built on it; the anchors only reduce conflicts, they do not remove conflicts between two tasks of one phase.
- **R-22 (2026-12-14, root, DAG decoupling):** `P12.03` (sandbox, input bundle and output check) no longer depends on `P11.18` (station skills). It tests the bundle with fixture station skills and a fixture skill manifest under `tests/fixtures/agents/`, so it can run while P11 writes the real skills; the test that the fake adapter loads each real station skill moves to `P12.07`, which now depends on `P11.18`. `plan/tasks/P12.md` and `plan/tasks/P11.md` are amended to match. Cost if wrong: a real skill whose shape differs from the fixture manifest is found at P12.07 instead of P12.03.
- **R-23 (2026-12-14, root, DAG decoupling):** `P7.04` (MCP server) depends on `P7.01a` (the `check` runner and lint stage), not on all of `P7.01`. The MCP `check` tool mirrors the command through its runner, so the browser audits (`P7.01b`) and media audits (`P7.01c`) are not needed to build or test it; they reach MCP through the same runner when they merge. `plan/tasks/P7.md` is amended to match. Cost if wrong: the MCP `check` tool's tests see fewer audit codes until P7.01b and P7.01c merge.
- **R-24 (2026-12-17, root, reel-lessons integration):** Integrate the 2026-12-16 reel edit lessons (`A1–A4`, `B1–B6`, `C1–C7`, `D1–D5`, `E1–E4`, `F1–F2`, `G1` from `reel-lessons.md`, gathered from reels 14, 16, 17, 18, 20, Sepehr 07 and Siavash story) directly into `plan/spec.md` (`F-02`, `F-03`, `F-04`, `F-12`, `F-23`, `F-31`, `F-33`, `F-37`, `F-40`, `F-42`, `F-43`, new `F-43b`, `F-44`, `F-45`, `F-46`, `F-47`, `F-49`, `F-60`, `F-62`) and add four implementation tasks to wire every missing guard and block into the edit system: `P5.15` (reusable OSM map block, `F-43b`), `P6.12` (preset-locked voice chain check and voice-quality QA, `F-33`/`F-50`/`F-54`), `P7.13` (per-line edit-list completeness, reel-local renderer ban, visual/matte/lip/unspoken-numbers/static-hold/jerk/still-vs-video/browser-crash/no-highlights guards, J/L-cut layer fixture and extra Persian corpus cases, `F-03`/`F-23`/`F-37`/`F-42`/`F-44`/`F-45`/`F-46`/`F-47`/`F-60`/`F-62`), and `P8.14` (host GPU queue command `cutroom gpu`, `F-12`). Studio's interim pre-Cutroom rule for `creators/**/reels/**` belongs in agent-kit (`packs/creator/`), not in Cutroom (C17). Cost if wrong: stricter `check` guards may flag older synthetic fixtures until those fixtures declare complete per-line fields and highlights.
- **R-25 (2026-12-17, root, `train/37` `encode` collision follow-up — RESOLVED in `train/46` `c1ac3b1`):** `train/37` kept `P8.08`'s `encodeNode` as the single `'encode'` registration in `packages/cli/src/commands/run.ts` so `compile.ts`'s `resolveProfileEncodeParams` (`draft`/`final` profiles) executes cleanly, while deferring `inputs.windows` and P6.05 export publishing. Resolved in `train/46` (`c1ac3b1`): `encodeNode` now declares `optionalInputs: { windows: 'json' }` and optional export preset/publishing fields (`format`, `exports`, `slug`, `rendersDir`, `presetsFile`), delegating final export runs to `exportNode` while preserving fast `draft` proxy scaling; `compile.ts` emits those fields on final edits with `export` entries and verified end-to-end with a non-9:16 (`reel` + `feed45`) test.
- **R-26 (2026-12-17, root, P14.04 staging soak deferral):** Accept the accelerated local soak harness (`tests/soak/run.test.ts`), the staging row S runner (`tests/soak/staging.ts`, including real same-pool urgent contention and DB scheduler `eta_seconds` reads), and `plan/reviews/P14-soak.md` as interim evidence for `P14.04`. The live 24-hour staging VM run cannot execute under C16 / `endgame.md` ("Do not post, deploy or touch any production machine or database") and is deferred until staging VM execution is explicitly authorized.
- **R-27 (2026-12-17, root, P14.08 Studio handover deferral):** Accept all Cutroom-side genericity sweep changes, config/env fixes (`banDashes` in `packages/app`, `CUTROOM_FONTS_DIR` in `check` and `doctor`, `CUTROOM_GPU_LOCK_PATH` in `deploy/factory.example.yaml` and `checkLockDir`, `manifest_transcript_file` miss check), and `scripts/check-generic.mjs` for `P14.08`. Defer the cross-repo Studio `cutroom/handover` branch (moving `blocks/series/**`, `blocks/captions/band/**`, and `migrate` into Studio extensions) until Cutroom v1.0.0 per `endgame.md` ("Studio is still built only after Cutroom v1.0.0. Do not start Studio tasks"). Remaining core generic constants (`packages/*/src`) are handled in `P15.04` (`D-51`).
