# Phase Gate: P1

- Verifier: Root (`gemini-4-neon-medium`), 2026-12-10 04:33 (+03:30)
- Branch / commit verified: `integration` after merging `origin/lane/p1-a` (`e55ad32`, R4 approved in `plan/reviews/lane-A-P1-1.md`)
- Verdict: **PASS**

## Gate criteria (`plan/testing.md` §7)
1. **All unit, property, and P1 contract tests (OTIO + CLI envelopes) + coverage floors (`COVERAGE_ENFORCE=1`):**
   - Command: `pnpm install --frozen-lockfile && COVERAGE_ENFORCE=1 bash scripts/ci.sh`
   - Result: exit 0 (`==> ci green`, 1m 01s):
     - Prettier format check: passed.
     - Typecheck (`tsc --noEmit`): 13/13 TS packages passed.
     - ESLint (`--max-warnings 0`, direction rule): 13/13 TS packages passed.
     - Vitest with `COVERAGE_ENFORCE=1` (excluding `bridge` until P2.06): all TS packages (`@cutwright/schema` 111 tests, `@cutwright/core` 433 tests, `@cutwright/cli` 91 tests, scripts 48 tests, remaining stubs) passed all coverage floors.
     - Python (`py/`): `ruff check` passed, `mypy cutwright_py` passed (4 source files), `pytest` 25 passed in 0.10s (3 `test_otio_contract.py`, 22 `test_protocol.py`).
     - Licence check: passed (195 node packages, 18 python packages).
     - Secret scan: passed (308 tracked files).
2. **`cutwright doctor` (stub):**
   - Command: `packages/cli/bin/cutwright doctor --json`
   - Result: exit 0, `"ok":true`, `durationMs: 208.85`, all 11 tools (`node`, `pnpm`, `uv`, `python3.12`, `ffmpeg`, `libx264`, `libvpx-vp9`, `aac`, `prores_ks`, `nvidia-smi`, `cuda`) `ok: true`, 0 findings.
3. **`lint` < 1s budget:**
   - `examples/reel-min/edit.yaml`: exit 0, `ok=True`, `findings=0`, **309 ms** (< 1000 ms).
   - `examples/story-min/edit.yaml`: exit 0, `ok=True`, `findings=0`, **307 ms** (< 1000 ms).
4. **Invalid fixtures produce expected finding codes:**
   - Command: `pnpm --filter @cutwright/schema exec vitest run test/load.test.ts --reporter=verbose`
   - Result: 61/61 passed, including exact expected finding code assertions for all 6 invalid fixtures (`unknown-key.yaml`, `wrong-type.yaml`, `missing-required.yaml`, `invalid-enum.yaml`, `syntax-error.yaml`, `env-not-allowed.yaml`).
