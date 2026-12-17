---
name: cutwright-develop
description: Use when changing Cutwright itself (a package, node, block, check, schema, CLI, MCP tool, server route, migration or skill): the code, structure, dependency, test and gate rules future work on Cutwright must follow. Also use when reviewing or planning a change to the Cutwright repo.
cutwright-version: '>=0.1.0'
---

# Cutwright develop

Use this skill for changes to the Cutwright codebase itself, not for editing a reel or story. Come back to the `cutwright` skill for core terms and the command map when the change is done or the job moves to using Cutwright.

This skill condenses the project rules for contributor agents. The full sources stay authoritative: `plan/constitution.md`, `plan/quality.md`, `plan/testing.md` and `plan/architecture.md` (sections 2, 4 to 9, 14, 16, 19 and 20).

## Steps

1. Scope the change before writing.
   - Read the code around the change and reuse its helpers, types, finding codes and test utilities. Never duplicate an existing helper or code.
   - Read the matching rules and sections: `plan/architecture.md` for the package owner, frozen interfaces, CLI flags and public surfaces; `plan/quality.md` for code and UX rules; `plan/testing.md` for the test kinds and coverage floor.
   - Name the owning package, the exported interfaces and finding codes, the tests that must fail first, and any structure, dependency, schema-version or ADR impact. A task changes only the files it owns and never edits a frozen interface without a ruling or ADR.
   - Done when you can name the exact files, public shapes, finding codes, tests and structure impact before editing.

2. Keep the structure sound (the project's strictest rule).
   - Package direction follows `plan/architecture.md` section 2: `schema`, then `core`, then `media`, `text`, `bridge`, `db`, then `graphics`, `takes`, `qa`, then `render`, then `nodes`, then `agents`, then `learn`, then `server`, then `cli` and `mcp`; `extension-api` depends only on `schema` and `core`; `app` imports only `schema` among Cutwright packages. No cycles, no deep imports (`@cutwright/x/src/...`), Python only through `bridge`, and only `db` holds SQL.
   - Inside a package, code sits in `src/<feature>/` with `index.ts` as the only entry from other features, tests beside the code as `*.test.ts`, and one concept per file. Never add a `utils`, `helpers`, `misc`, `common` or `shared` folder: put code with the feature it serves or in a package that names what it does.
   - A new package, top-level folder, dependency edge, extension point, table or public interface needs an ADR in `docs/adr/NNNN-<slug>.md` and an updated structure map and `docs/structure.md` in the same commit. A fix that would bend the structure is done properly or parked, never a shortcut "for now".
   - Size budgets: a file over 400 lines or a function over 60 lines fails unless listed in `structure.yaml` exceptions with a reason and expiry phase (the quality guide keeps files under about 300 lines and asks a reason for functions over 50). Dead code and unused exports or dependencies fail the dead-code check; delete what the change makes unused.
   - Published surfaces are versioned: spec files carry `version:` and a `cutwright migrate` step for every bump; the CLI JSON envelope, OpenAPI document, extension API semver, MCP tools and forward-only database migrations never break without the version move and ADR; nothing public is removed without a deprecation finding for at least one minor version.
   - Pin the rule, never a count or literal list: derive behaviour from manifests, registries and schemas, and write tests that assert the rule rather than a fixed index or count (2026-10-27).
   - Naming: packages `@cutwright/<noun>`; CLI commands `cutwright <noun> <verb>`; finding codes by package range; tables plural snake case; API routes plural nouns; events `<noun>.<past-verb>`; config keys snake case; one name per concept from `docs/glossary.md`.
   - Done when `pnpm structure` passes, the map and `docs/structure.md` match the tree, and any structural change carries its ADR.

3. Write code to the quality bar.
   - TypeScript: strict with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch` and `verbatimModuleSyntax`, ESM on ES2023. ESLint strict and stylistic type-checked rules with zero warnings: no `any`, no non-null `!`, no floating promises, no default exports, no cycles. Parse data at every boundary (file, CLI args, env, network, Python bridge, browser) with its zod schema; inside a package trust the types and do not re-validate.
   - Errors: throw only `CutwrightError` with a registered finding code; every finding has a plain message, the exact fix hint, and a location (file, line, key path, frame or time). Catch only where you add context or recover; never swallow. Async work takes an `AbortSignal`. No global state, no `process.exit` outside `packages/cli/src/main.ts`, no `console.log` outside the CLI renderer.
   - Python: 3.12, ruff rules E, F, I, B, UP, SIM, RUF and D with Google docstrings, `mypy --strict`, pydantic 2 models at the bridge, pytest with `--strict-markers`; no bare `except` and no `print` to stdout outside the bridge writer.
   - Shared: every exported function, class and type has a TSDoc block or Google-style docstring (purpose, args, returns, throws); section comments above non-trivial blocks and comments that say why. Magic numbers live in presets or named constants with a comment naming where the value came from. Every `TODO` is `TODO(<owner>): <what>; fix when <trigger>.` and listed in the report.
   - Let the code name what the value holds (`segmentEndFrame`, not `e`, `end2` or `tmp`); loop indices `i` and `j` are for trivial numeric loops only.
   - Persian and right-to-left text are first-class: preserve ZWNJ, isolate Latin runs, follow the preset digit rule, and never put an em dash or en dash in user-visible caption, card or app text. Developer text (code, comments, logs, internal errors, docs) is English.
   - Keep the built-in product generic: no person, company, creator, host, database instance, storage provider or private path in code, blocks, presets, examples, skills or docs; examples use the demo workspace.
   - Done when typecheck and lint pass with zero warnings, new exports carry docs, and every error path has a registered finding code with a useful hint.

4. Add the right tests first.
   - Write the failing test before the code and watch it fail for the expected reason. For a new module, test against a minimal stub so each test fails on its own instead of one import error hiding them all. Pin every behaviour and edge case the task names. A failing check is fixed, never skipped, loosened, marked expected-fail or deleted.
   - Unit tests live in `packages/<p>/test/*.test.ts` or `py/tools/<t>/tests`; coverage floors are 95 percent lines and 90 percent branches for `schema`, `core`, `text` and `bridge`, and 85 percent lines for other packages. Assert behaviour, not only executed lines.
   - Add fast-check property tests for time conversions and rounding, preset merge, caption chunking, cut gap rules, cache key canonicalisation and timeline invariants (no overlaps in a track, nested durations).
   - Contract tests: zod schemas against pydantic JSON Schemas for every Python node, every CLI `--json` envelope against the `Envelope` schema, interchange exports readable by the standard reader, and every built-in block through both block lints.
   - Golden tests: synthetic media from `tests/fixtures/media/make.sh` (outputs gitignored and regenerated in CI); small golden stills under `tests/golden/<suite>/` compared exactly for deterministic CPU paths and at PSNR 45 dB or higher for browser paths. Updating a golden needs `--update-golden` and a ledger line saying why. Audio goldens compare loudness, peak and onset frames, not bytes.
   - Persian corpus: `tests/fixtures/persian/corpus.yaml` lines run through every caption style and both engines with golden stills and a DOM order check. Include plain Persian, ZWNJ words, Arabic yeh and kaf input, Persian and Latin digits, a number with a thousands separator (a lint error), Latin terms inside Persian, a Persian suffix after a Latin word, emoji, trailing punctuation, an em dash and an en dash (lint errors) and a two-line wrap.
   - Real-world tests are tagged `@real` and run with `pnpm test:real` on the build machine against `$CUTWRIGHT_FIXTURES`, listed in `fixtures.manifest.yaml` with SHA-256; outputs go to `~/.cache/cutwright/real/<test>/`. Never copy real footage into the repo.
   - Factory tests: database tests against a throwaway database from `scripts/test-db.sh` with migrations from empty and seeded rows through the database package only; API tests against the generated OpenAPI document and a role matrix of every route times every role; scheduler property and concurrency tests that run 5 times in a row at the gate; browser journeys on desktop and phone viewports with the deterministic fake agent adapter and Persian RTL golden stills at PSNR 45 dB or higher; agent scenarios through the fake adapter plus `@real` smoke jobs; learning tests with seeded feedback and issues; server budgets (inbox and station API p95 under 200 ms with 40 edits and 5 users, an event reaching a client within 1 second).
   - Before depending on an editor integration, qualify the exact SDK, editor edition and operating system with a small real import, edit and export test; map dropped interchange features to `CR-W8301` to `CR-W8304` (2026-11-17).
   - Generated stage layers follow one written contract: `back` sits behind the person multiplied by 1 minus the matte, `front` holds captions, `wall` and `full` follow their layer rules, so scenes built in parallel compose without guessing (2026-11-11). Keep that contract in the composition generator tests.
   - Algorithm edge cases belong in the node: when a far subject's head is narrower than the 23 px the head tracker needs, fall back to the bounding box of the subject's own connected alpha component (2026-11-16).
   - Done when each new behaviour or edge has a test that fails without the code, coverage floors pass, and every applicable test kind above is covered.

5. Keep skills and docs current in the same commit.
   - A new or changed command, key, finding, block, station or action updates the skill that teaches it in the same commit, and regenerates the generated references from the code. Never hand-edit generated references; the drift check fails when they disagree with the source.
   - A docs test fails on any undocumented schema key or finding code; `docs/glossary.md` is the one vocabulary for code, CLI, docs, findings and skills; the skills link graph check fails on a broken link, an orphan skill or two skills claiming one job.
   - Every command a skill shows is real and tested against the demo workspace or `examples/`: a fenced `cutwright` command must exit 0, or end with `# expect-fail` when it demonstrates a failure.
   - Done when the affected skill, generated references and docs change with the code and their checks pass.

6. Run every gate and report the real output.
   - Before done: `pnpm typecheck`, `pnpm lint` (zero warnings), tests with `COVERAGE_ENFORCE=1` and `BRIDGE_COVERAGE_ENFORCE=1`, Python `uv run ruff check`, `uv run mypy cutwright_py` and `uv run pytest` under `py/` when Python changed, `pnpm structure` and `pnpm structure --report` for a review or phase gate, `cutwright doctor`, and the licence and secret scans. Run `bash scripts/ci.sh` or `pnpm run ci` (not `pnpm ci`, which pnpm 12 reserves for its built-in clean install).
   - Real-world tests (`pnpm test:real`) run on the build machine against the verified fixture manifest; a phase gate's manual checks are reported separately, never claimed as passed by a worker alone.
   - Never skip, disable, loosen, mark expected-fail or bypass (`--no-verify`) a test, lint, type, format, licence, secret or structure gate, and never edit a fixture or golden to hide a regression.
   - Stage files by name, commit one logical conventional change naming the task id, write the ledger line, and leave no scratch files, renders, media, caches or secrets in the tree.
   - Done when every applicable command passes and the report pastes the real output of the task test command, typecheck, lint, structure check and any touched Python checks, naming whatever was deferred to the build machine.

## Reference

- **UX rules.** Lint before heavy work: all findings at once, sorted by file and line, in under 1 second for a 2-minute reel spec, with "did you mean" suggestions for unknown keys, blocks, creators and nodes. Each finding says what is wrong and the exact fix. Destructive cache commands ask for `--yes`; `run` prints the plan summary first; a new edit from `cutwright new` passes lint before the person touches it; long nodes report progress on one line and `--json` streams progress events on stderr. Interrupt anything and continue; no partial output under a final name. Budgets: `lint` under 1 second, `plan` under 2 seconds, CLI start under 300 ms, `check` without renders under 20 seconds. Every external dependency failure maps to a finding with the exact install or fix command.
- **Machine guards.** Heavy work takes `~/.cache/cutwright/heavy.lock`; GPU work takes the configured GPU lock; every child runs under a memory cap (`systemd-run --user --scope` with `MemoryMax` and `MemorySwapMax=0`, falling back to `prlimit --as`); a node declares its output size estimate and refuses to start under 2x that free disk; a node declares `decoders4k` and never runs more than one 4K decoder at a time with `-threads 2`; server pools replace the heavy lock while keeping every child memory cap. Never add a heavy job without its declaration and lock.
- **Review checklist.** A task passes review only when every line is yes: the change does exactly the task's bullets and nothing more; interfaces match the architecture exactly; every acceptance check has a test seen failing without the change; types are strict with boundaries parsed; every error uses a registered finding code with message and hint; docs, comments and names are in place; no logic is duplicated and no dependency is undocumented; no dead code, debug output or leftover files remain; Persian and RTL rules hold with no dashes; machine guards are declared; the teaching skill and generated docs changed in the same commit; structure passes; and the report pastes real command output.
- **Bridge and CLI shapes.** A Python node reads one JSON request on stdin (`protocol`, `operation`, `params`, `inputs`, `out_dir`, `tmp_dir`) and writes one JSON response on stdout (`protocol`, `ok`, `outputs`, `findings`, `tool_version`); logs go to stderr as JSON lines; failed requests exit 1 with findings, a crash becomes `CR-E2001`. Cancellation sends SIGTERM then SIGKILL after 10 seconds; tools write to `tmp_dir` and move at the end. CLI exit codes: 0 success, 1 findings with an error or failed run, 2 usage error, 3 human gate waiting, 130 interrupted. Global flags: `--json`, `--quiet`, `--debug`, `--no-color`, `--workspace`, `--server`.
- **Edit files and state.** `<edit>/.cutwright/` holds content-addressed cache, run folders (plan, state, log) and the run lock; `<edit>/edit/` holds generated human files (`words.json`, `takes.yaml`, `choices.json`, `segments.yaml`, `timeline.json`, `review_notes.json`); `<edit>/renders/` holds finals and stills. State statuses are `pending`, `running`, `done`, `failed`, `waiting-human`, `skipped`.
- **Dependencies and licences.** Allowed with notices kept: MIT, BSD, ISC, Apache-2.0 (keep `NOTICE`), Unlicense, CC0, OFL for fonts, MPL-2.0 only as an unmodified dependency. Never copy or depend on code whose licence forbids derivatives, or on GPL, AGPL, LGPL-linked native code or non-commercial weights; call ffmpeg only as a separate program. Every third-party dependency needs a line in `docs/dependencies.md` (name, version, licence, why, size) and one version across the workspace catalog; record the decision in the same commit.
- **Phase gates and usability.** Phase gates (`plan/testing.md` section 7) run unit, contract, golden, Persian, factory, structure and real-world checks by the root, never from a lead's claim alone. The usability test gives a fresh worker only the workspace, footage, script and skills, with no access to source: it must write zero code files, keep the edit spec under 200 lines, pass export QA, and hit no finding whose hint failed it.

## Never

- Copy, import or vendor code under a forbidden licence or add a dependency without its decision line and documented licence.
- Commit secrets, `.env` files, footage, renders, audio masters, model weights, caches or any file over 5 MB; reference fixtures by SHA-256 in the manifest.
- Run heavy, GPU or 4K jobs without the memory cap, lock and decoder declaration.
- Put an em dash or en dash in user-visible text, or break Persian RTL, ZWNJ, digit or Latin-run rules.
- Change structure or a frozen interface without an ADR, ruling and map update; never leave a structural shortcut "for now".
- Skip, loosen, delete, mark expected-fail or `--no-verify` a test, lint, type, format, licence, secret or structure gate.
- Add code or docs that name a person, company, creator, host, storage provider or private path; keep examples generic and media rights-cleared.
- Use `git add -A` or `git add .`, force-push over foreign commits, or print a secret value.

## Next

- Read `../cutwright/SKILL.md` for core terms and the command map.
- Read `../cutwright-debug/SKILL.md` when a check or command in the repo fails.
- Read `../cutwright-extensions/SKILL.md` before adding an extension point, and `../cutwright-self-host/SKILL.md` before changing deploy, migration or server setup.

## Related

- `../cutwright-review/SKILL.md` for judging an edit and acting on review notes.
- `../cutwright-presets/SKILL.md` for preset, format and playbook shapes.
- `../cutwright-blocks/SKILL.md` for block contracts and the HyperFrames integration.
- `../cutwright-factory/SKILL.md` for server station and action behaviour.
