#!/usr/bin/env bash
# Cutwright CI gate: format, types, lint, tests, then the conditional checks.
#
# Run via `pnpm run ci` or `bash scripts/ci.sh`. Note: bare `pnpm ci` is
# pnpm 12's built-in clean frozen-lockfile install command and does not
# run this script (the `ci` npm script is reached with `pnpm run ci`).
#
# Conditional checks activate automatically when their owners merge:
#   - Python checks when `py/pyproject.toml` exists (P0.06)
#   - licence check when `scripts/check-licences.mjs` exists (P0.07)
#   - secret scan when `scripts/scan-secrets.mjs` exists (P0.07)
#   - generic check when `scripts/check-generic.mjs` exists (P14.08); it
#     reports SKIP, never PASS, while `CUTWRIGHT_BANNED_FILE` is unset
#
# Coverage floors (`plan/testing.md` section 1) are enforced from P1:
# run with `COVERAGE_ENFORCE=1` and the Vitest configs turn coverage on
# with their per-package thresholds. The variable is read here and passed
# through to every child `pnpm` command unchanged.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

export COVERAGE_ENFORCE="${COVERAGE_ENFORCE:-0}"

echo "==> format check"
pnpm format:check

echo "==> typecheck"
pnpm typecheck

echo "==> lint"
pnpm lint

echo "==> test (COVERAGE_ENFORCE=${COVERAGE_ENFORCE})"
if [[ "${COVERAGE_ENFORCE}" == "1" ]]; then
  # Per-package configs carry the coverage floors from
  # `plan/testing.md` section 1, and Vitest treats coverage as a global
  # option in projects mode, so enforce them with standalone per-package
  # runs plus the scripts project (which is not a pnpm package).
  pnpm -r test
  pnpm exec vitest run --project scripts
  # The per-package configs do not include the parity suite, so every
  # coverage-enabled phase gate runs its serial project explicitly.
  echo "==> parity suite (COVERAGE_ENFORCE=1)"
  pnpm test:parity
else
  # Root Vitest projects include tests/parity/hyperframes, so the
  # normal phase gate runs the parity suite here too.
  pnpm test
fi

echo "==> skill command tester"
node scripts/test-skills.mjs

echo "==> playbook shape check"
node scripts/test-playbooks.mjs

echo "==> performance budgets"
pnpm exec vitest run --config bench/vitest.config.ts --maxWorkers=1

echo "==> picks e2e (Playwright)"
pnpm --filter @cutwright/takes run test:e2e

if [[ -f "py/pyproject.toml" ]]; then
  echo "==> python checks (py/)"
  (cd py && uv sync --all-packages && uv run ruff check && uv run mypy cutwright_py && uv run pytest)
else
  echo "==> python checks skipped (no py/pyproject.toml yet)"
fi

if [[ -f "scripts/check-licences.mjs" ]]; then
  echo "==> licence check"
  node scripts/check-licences.mjs
else
  echo "==> licence check skipped (no scripts/check-licences.mjs yet)"
fi

if [[ -f "scripts/scan-secrets.mjs" ]]; then
  echo "==> secret scan"
  node scripts/scan-secrets.mjs
else
  echo "==> secret scan skipped (no scripts/scan-secrets.mjs yet)"
fi

if [[ -f "scripts/check-glossary.mjs" ]]; then
  echo "==> glossary check"
  node scripts/check-glossary.mjs
else
  echo "==> glossary check skipped (no scripts/check-glossary.mjs yet)"
fi

if [[ -f "scripts/check-file-sizes.mjs" ]]; then
  echo "==> file size check"
  node scripts/check-file-sizes.mjs
fi

if [[ -f "scripts/check-generic.mjs" ]]; then
  echo "==> generic check"
  node scripts/check-generic.mjs
else
  echo "==> generic check skipped (no scripts/check-generic.mjs yet)"
fi

echo "==> ci green"
