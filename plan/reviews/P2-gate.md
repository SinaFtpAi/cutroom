# Phase Gate: P2

- Verifier: Root (`gemini-4-neon-medium`), 2026-12-10 18:42 (+03:30)
- Branch / commit verified: `t/P2-gate-sync` (`9af6775`, merging `origin/lane/p2-b` R4 round 2 approved + P2 finding codes, per-package licences, lint/format fixes, and systemd-first bridge memory cap + actionable stderr surfacing), merged `--no-ff` into `integration`
- Verdict: **PASS**

## Gate criteria (`plan/testing.md` §7)
1. **Bridge contract tests, coverage floors (`COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1`), machine-guard tests, Python tools, licences, secret scan:**
   - Command: `systemd-run --user --scope -q -p MemoryMax=10G -p MemorySwapMax=0 bash -c "COVERAGE_ENFORCE=1 BRIDGE_COVERAGE_ENFORCE=1 bash scripts/ci.sh"`
   - Result: exit 0 (format check, typecheck, eslint, all 13 TS packages + scripts vitest with coverage floors including `@cutwright/bridge`, Python `ruff` + `mypy` 9 files + `pytest` 322 collected, licence check with `R-12` scoped exception for `soxr`, secret scan).
2. **Real-world footage suite (`pnpm test:real`, including ingest of every real fixture):**
   - Command: `systemd-run --user --scope -q -p MemoryMax=10G -p MemorySwapMax=0 pnpm test:real`
   - Result: exit 0 (`5 passed (5)`, `21 passed | 1 skipped (22)` in 120.47 s):
     - `packages/media/test/probe.real.test.ts`: 9/9 passed (2.09 s)
     - `packages/nodes/test/voice-clean.real.test.ts`: 1/1 passed (4.23 s)
     - `packages/nodes/test/align.real.test.ts`: 1/1 passed (18.84 s)
     - `packages/nodes/test/transcribe.real.test.ts`: 1/2 passed, 1 skipped (24.32 s; optional OpenRouter Gemini cloud test skipped because `OPENROUTER_API_KEY` is unset per `orchestration.md` §9 item 5; local transcribe passed through systemd-capped bridge)
     - `packages/nodes/test/ingest.real.test.ts`: 9/9 passed (119.78 s; RW-1 through RW-6 real fixtures + RW-1 joined camera parts frame-exact)
3. **Real `cutwright doctor`:**
   - Command: `packages/cli/bin/cutwright doctor --json`
   - Result: exit 0, `"ok":true`, `durationMs: 5763.13`, 15/16 checks `ok: true` (`node`, `pnpm`, `uv`, `python-envs`, `ffmpeg`, `ffmpeg-encoders`, `hyperframes`, `hyperframes-browser`, `fonts`, `gpu`, `torch-cuda`, `memory-cap` systemd-run user scope, `disk` 500.6 GiB free, `cache-size` 16.3 GiB / 20 GiB, `lock-dir`), 1 optional warning (`CR-W9126`: `OPENROUTER_API_KEY` not set).

## Rulings recorded
- `R-12`: Scoped exception for `soxr` 1.2.0 (LGPL-2.1-or-later, native, statically linked via `clearvoice` -> `librosa` in optional `voiceenhance` tool's isolated uv env), flagged for Sina in the morning report.
- Accepted Lane B ruling `LB-2` (direct `transformers` wav2vec2 CTC backend for `align`, replacing `whisperx` which conflicted on `torch~=2.8`/`huggingface-hub<1.0`).
