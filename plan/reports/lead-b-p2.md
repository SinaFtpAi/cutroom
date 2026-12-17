# Lane B — Phase P2 Completion Report

- **Branch:** `lane/p2-b`
- **Date:** 2026-12-10
- **Tasks completed (all 12):** `P2.01` through `P2.12` (see `plan/ledger/B.md` for per-task merge SHAs, reviews, rulings `LB-1`/`LB-2`, and proposals).

## Tasks Resumed & Completed in This Session

1. **P2.05 — Frame server** (`merge: 51db4f7`)
   - R2 review (`r-p2-05`): `changes` (1 blocker: rotated inputs missing `-noautorotate`, 3 minor: CFR TSDoc, 4K assertions, abort check before cache hit).
   - Fix round 1 (`6fd36bf`): added `-noautorotate` + rotated fixture test, documented CFR assumption, checked abort signal before cache hit, asserted output-side `-threads 2` and default 4K `memoryMb === 2048`.
   - Lead R3 verification: `COVERAGE_ENFORCE=1 pnpm --filter @cutwright/media test` (11 files, 205 tests passed, 90.63% lines), `typecheck`, `lint` passed.

2. **P2.11 — Doctor and setup v2** (`merge: b6469b9`)
   - R2 review (`r-p2-11`): `changes` (4 major: unregistered `CR-E9xxx` codes -> Proposal logged for Lane A/Root, 5 warning codes with `E` prefix -> renamed to `CR-W9xxx`, HyperFrames fix actions missing `cwd: context.repoRoot`, real `--fix` / `uv sync` run; 7 minor).
   - Fix round 1 (`56471da`): renamed 5 warning codes (`CR-W9119`, `CR-W9120`, `CR-W9121`, `CR-W9124`, `CR-W9126`), added `cwd: context.repoRoot` to HyperFrames fix actions, aligned `prlimit` `required: false` and `lockDirWritable` comment, bumped cache-probe test timeout to 15s.
   - Lead R3 verification: `COVERAGE_ENFORCE=1 pnpm --filter @cutwright/media test` (188 passed), `pnpm --filter @cutwright/cli test` (17 passed), `typecheck`, `lint`, `setup.sh --check-only --json` (`ok: true`, all 11 tools ok) passed.

3. **P2.12 — Ingest and proxy nodes** (`merge: cd2395c`)
   - R2 review (`r-p2-12`): `changes` (1 blocker: `ingest` and `proxy` wrote to `ctx.outDir` instead of `ctx.tmpDir` required by frozen executor contract; 4 major: part rate compatibility check, `sources.json` path determinism, `CR-E3101` mismatch tests, `@real` wording; 5 minor).
   - Fix round 1 (`7e5a414`): wrote outputs under `ctx.tmpDir` and returned `ctx.tmpDir` paths, enforced matching frame rates across multi-part inputs (`CR-E3002`), made `sources.json` `path` deterministic (logical basename), added `CR-E3101` mismatch guard tests and PQ synthetic clip test, extracted shared helpers to `packages/nodes/src/internal/media-helpers.ts`, updated `@real` comment.
   - Lead R3 verification: `pnpm --filter @cutwright/nodes test` (7 files, 63 passed), `pnpm exec vitest run --project real packages/nodes/test/ingest.real.test.ts` (9/9 passed), `typecheck`, `lint`, `format:check` passed.

## Full Lane B Verification (on `lane/p2-b` after all merges)

- `COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 pnpm --filter @cutwright/media --filter @cutwright/bridge --filter @cutwright/nodes test` -> **PASS**
  - `@cutwright/bridge`: 35 passed (100% lines, 98.68% branches)
  - `@cutwright/media`: 205 passed (90.63% lines)
  - `@cutwright/nodes`: 63 passed (88.48% lines)
- `pnpm --filter @cutwright/cli test` -> **PASS** (17 passed)
- `cd py && uv run ruff check` -> **PASS** (`All checks passed!`)
- `cd py && uv run mypy cutwright_py/src` -> **PASS** (4 source files, 0 issues)
  - *Note for P2 Gate:* `uv run mypy cutwright_py` (including `tests/`) flags `echo.cutwright_node` missing stubs and an unused `type: ignore` in `test_protocol.py:151`; `uv run pytest` from `py/` without `--import-mode=importlib` hits test-filename collisions across `py/tools/*/tests/`. Running per-package `uv run pytest` passes all 11 suites:
    - `cutwright_py/tests`: 39 passed
    - `tools/align/tests`: 74 passed
    - `tools/depth/tests`: 8 passed
    - `tools/echo/tests`: 5 passed
    - `tools/matte/tests`: 11 passed
    - `tools/mattehq/tests`: 16 passed, 1 skipped (`@real`)
    - `tools/segment/tests`: 13 passed
    - `tools/takepick/tests`: 61 passed
    - `tools/transcribe/tests`: 60 passed
    - `tools/voiceclean/tests`: 23 passed
    - `tools/voiceenhance/tests`: 11 passed
    - **Total Python:** 321 passed, 1 skipped
- `pnpm -r typecheck && pnpm -r lint` -> **PASS** (all 14 workspace packages, 0 warnings)

## Open Proposals for Root / P2 Gate

See `plan/ledger/B.md` for full details:
- Register Lane B finding codes in `packages/core/src/findings/registry.ts` (Lane A) and regenerate `docs/findings/`:
  - `P2.01`/`P2.03`/`P2.06`: `CR-E2002`, `CR-E3001`, `CR-E3002`, `CR-E3003`, `CR-I3001`
  - `P2.07`: `CR-E2101`, `CR-E2102`, `CR-E2103`, `CR-W2103`
  - `P2.08`: `CR-E5102`, `CR-E5103`, `CR-W5103` (`CR-W5101` already registered)
  - `P2.10`: `CR-E2110`, `CR-E2111`, `CR-E2112`, `CR-E2113`, `CR-I2110`
  - `P2.11`: `CR-E9110`..`CR-E9118`, `CR-E9122`, `CR-E9123`, `CR-E9125`, `CR-W9119`, `CR-W9120`, `CR-W9121`, `CR-W9124`, `CR-W9126`
- Record Python ML dependencies & model weight licences in `plan/decisions.md` and `scripts/licences.allow.json` (`P2.07`, `P2.08` whisperx->transformers ruling `LB-2`, `P2.09`, `P2.10`).
- Reconcile `py/pyproject.toml` (`--import-mode=importlib` for workspace-wide `pytest`, and `mypy` test-path config) for `scripts/ci.sh`.
