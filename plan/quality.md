# Cutwright quality bar

"Like a strong company wrote it." This file turns that into rules a worker can follow and a reviewer can check.
The kit rules apply on top (`rules/global/coding-standards.md`, `code-comments.md`, `technical-debt.md`,
`git-workflow.md`, `safety.md`, `durable-work.md`); read them once per session.

## 1. Code rules

### TypeScript
- `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`,
  `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`, ESM, `target` ES2023.
- ESLint `strict-type-checked` + `stylistic-type-checked`, plus: no `any`, no non-null `!`, no floating promises,
  no default exports, `import/no-cycle`, the package direction rule (`architecture.md` §2). Zero warnings.
- Data crossing a boundary (file, CLI args, env, network, Python bridge, browser) is parsed with its zod schema at
  the boundary. Inside a package, types are trusted: no defensive re-validation.
- Errors: throw only `CutwrightError` with a registered finding code. Catch only where you can add context or
  recover; never swallow. Async work takes an `AbortSignal`.
- No global state; no `process.exit` outside `packages/cli/src/main.ts`; no `console.log` outside the CLI renderer.
- Files stay under about 300 lines; a function over about 50 lines needs a reason in its docstring.
- Names say what the value holds (`segmentEndFrame`, not `e`, `end2`, `tmp`).

### Python
- Python 3.12, `ruff` (rules E, F, I, B, UP, SIM, RUF, D with Google docstrings), `mypy --strict`, pydantic 2 models
  at the bridge, `pytest` with `--strict-markers`. No bare `except`; no `print` to stdout outside the bridge writer.

### Shared
- Every exported function, class and type has a TSDoc block or Google-style docstring: purpose, params, returns,
  throws (`code-comments.md`). Section comments above non-trivial blocks; comments say why.
- Magic numbers live in presets or named constants with a comment saying where the value came from (for example
  `// gaps measured on reel 08 v2, EDITING_PLAYBOOK 2026-11-17`).
- Every `TODO` is `TODO(#<issue>|<owner>): <what>; fix when <trigger>.` and listed in the task report.
- No dependency is added without a line in `decisions.md` (name, version, licence, why, size).

## 2. User experience rules (the "never feels problematic" bar)

1. **Lint before work.** Anything wrong in a user file is reported by `cutwright lint` in under a second, all at once
   (not the first error only), sorted by file and line.
2. **Every finding is actionable.** Message: what is wrong, in plain words. Hint: the exact fix
   ("Add `fps: 30` to `format` in presets/sina/reel.yaml" not "invalid config"). Location: file, line, column and key
   path, or frame and time.
3. **Suggestions.** Unknown keys, block names, creators and node names get a "did you mean" from the nearest valid
   names (edit distance).
4. **No surprises.** A command does only what its name says; destructive cache operations ask for `--yes`; `run`
   prints the plan summary first (nodes to run, cached, estimated time and disk).
5. **Progress.** Long nodes report progress (frames done of total, ETA) on one updating line; `--json` streams
   progress events as JSON lines on stderr.
6. **Resumable and atomic.** Interrupt anything at any moment; the next run continues; no corrupt output is ever left
   under a final name.
7. **Helpful defaults.** A new edit from `cutwright new` passes `lint` before the user touches it.
8. **Same words everywhere.** One glossary (`docs/glossary.md`): edit, segment, shot, take, line, cue, block, layer,
   preset, workspace. Code, CLI, docs, findings and skills use only these words.
9. **Performance budgets** (tested in CI on fixtures): `lint` < 1 s for a 2-minute reel spec; `plan` < 2 s; CLI start
   < 300 ms; `check` without renders < 20 s.
10. **Doctor knows.** Every external dependency failure maps to a finding whose hint is the exact install or fix
   command for Ubuntu.

## 3. Task review checklist (task reviewer and lead use this, in this order)

A task passes only when every line is "yes". Write each "no" as one finding with file:line.

**Spec compliance**
1. Does the change do exactly what the task file says, for every bullet of "Do", and nothing it did not ask?
2. Do the interfaces match `architecture.md` exactly (names, types, file paths)? Any change to a frozen item without
   a ruling is an automatic fail.
3. Does every acceptance check of the task have a test that would fail without the change? Was it seen failing
   (the report shows the failing run)?

**Code quality**
4. Types strict, no `any`, no `!`, boundary parsing with zod or pydantic, no re-validation inside.
5. Every error path raises a registered finding code with a useful message and hint; codes documented.
6. Docstrings and section comments present and explain why; names say what they hold.
7. No duplicated logic that an existing package already has; no new dependency without a decision line.
8. No dead code, commented-out code, debug output or leftover files.
9. Persian and RTL rules respected in any user-visible text (C8); no em or en dash.
10. Machine guards declared for heavy, GPU, 4K and memory (C9).
10b. Skills (D-45): a new or changed command, key, finding, block, station or action updates the skill that teaches
    it in the same commit; generated references regenerated; `skills.md` graph check passes.
10a. Structure (C18): `pnpm structure` passes; code sits in the feature folder that owns it; no new package, top-level
    folder, dependency edge, extension point, table or public interface without an ADR and the map updated in the
    same commit; no new budget exception without a reason and an expiry; nothing generic-breaking (C17).

**Evidence**
11. The report pastes the real output of: the task's test command, `pnpm -r typecheck`, `pnpm -r lint`, and for
    Python `uv run ruff check`, `uv run mypy`, `uv run pytest` of the touched tool.
12. The lead re-ran those commands itself and got the same result.

## 4. Lane review checklist (cross-lane Hydrogen, at the end of a lane's phase work)

1. Read the lane's ledger and `git log --stat` for the lane branch; list tasks marked done without a lead-run test
   output: each is a fail.
2. Run the full lane test suite and the phase's real-world tests yourself.
3. Look for cross-task problems a task review cannot see: two helpers doing one job, inconsistent naming, a finding
   code reused for two meanings, a schema field used differently by two packages, error messages in two styles.
4. Check the docs and finding registry entries for everything the lane added.
5. Check package direction and that no frozen interface drifted; read `pnpm structure --report` and name anything
   growing the wrong way (a package gaining unrelated features, coupling rising, exceptions piling up, a hot spot);
   each becomes a structure task before the phase gate.
6. Verdict: `approve`, or `changes` with a numbered list; the lane lead fixes and asks again (max 3 rounds, then the
   root rules).

## 5. Definition of done

- **Task:** checklist §3 all yes; committed with a conventional commit naming the task id; pushed; ledger line written;
  task file status `done` with the commit SHA.
- **Phase:** every task done or parked with a ruling; lane reviews approved; phase gate in `testing.md` passed by the
  root itself; `STATUS.md` updated; tag `phase-N` pushed.
- **Project:** `testing.md` → Final system test all pass, morning report written.
